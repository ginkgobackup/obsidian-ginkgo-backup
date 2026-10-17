import { Notice, TFile, debounce, type EventRef, type Debouncer } from "obsidian";
import { GinkgoBackupClient } from "./api";
import { encodeText, encodeBinary } from "./encoding";
import { t } from "./i18n";
import { formatBytes, logError, isPathExcluded, isENOENT } from "./utils";
import { handleError } from "./ui-utils";
import type { GinkgoBackupSettings, FilePush } from "./types";
import { sanitizeDeviceId, type DeviceStore } from "./device-store";

const PENDING_CACHE_FILENAME = "pending.json";
const HASH_CACHE_FILENAME = "hash-cache.json";
const CACHE_ROOT = "plugins/ginkgo-backup";

/**
 * 各设备独立的缓存目录：`<configDir>/plugins/ginkgo-backup/devices/<deviceId>/`。
 *
 * 为什么不放在 plugins/ginkgo-backup 根目录？缓存文件位于 vault 内，会被
 * OneDrive 等同步工具推到其它电脑。若多台电脑共用一个目录，pending/hash 缓存
 * 会互相覆盖（本机 A 的 hash 基线被 B 的覆盖 → 漏备；pending 被清 → 丢推送）。
 * 按 deviceId 分子目录后，每台电脑只读写自己的目录。
 *
 * 注意：不硬编码 `.obsidian`，因为配置目录位置可被 Obsidian 自定义（见官方插件规范）。
 */
function cacheDirFor(configDir: string, deviceId: string): string {
	return `${configDir}/${CACHE_ROOT}/devices/${sanitizeDeviceId(deviceId)}`;
}

export class StagingManager {
	private app: import("obsidian").App;
	private client: GinkgoBackupClient;
	private settings: GinkgoBackupSettings;
	private device: DeviceStore;
	private getVaultSourceId: () => number;

	pendingModifiedFiles: Set<string> = new Set();
	private lastPushedHashes: Map<string, string> = new Map();
	private debouncedSavePending?: Debouncer<[], unknown>;
	private debouncedStagingPush?: Debouncer<[], unknown>;
	private modifyEventRef?: EventRef;
	private registerEvent: (ref: EventRef) => void;

	constructor(
		app: import("obsidian").App,
		client: GinkgoBackupClient,
		settings: GinkgoBackupSettings,
		device: DeviceStore,
		getVaultSourceId: () => number,
		registerEvent: (ref: EventRef) => void
	) {
		this.app = app;
		this.client = client;
		this.settings = settings;
		this.device = device;
		this.getVaultSourceId = getVaultSourceId;
		this.registerEvent = registerEvent;
	}

	private get cacheDir(): string {
		return cacheDirFor(this.app.vault.configDir, this.device.getDeviceId());
	}

	private get pendingCachePath(): string {
		return `${this.cacheDir}/${PENDING_CACHE_FILENAME}`;
	}

	private get hashCachePath(): string {
		return `${this.cacheDir}/${HASH_CACHE_FILENAME}`;
	}

	async initialize() {
		this.debouncedSavePending = debounce(() => this.savePendingCache(), 5000);
		await this.ensureCacheDir();
		await this.migrateLegacyCache();
		await this.loadHashCache();
		await this.loadPendingCache();
		// 必须在此初始化防抖推送与 modify 监听；否则仅在用户改设置时才会通过
		// updateSettings() 间接触发，导致插件启动后即时推送完全不生效。
		this.setupAutoBackup();
	}

	/** 确保本机缓存目录存在（mkdir 对已存在目录会抛错，忽略即可）。 */
	private async ensureCacheDir() {
		const adapter = this.app.vault.adapter;
		try {
			await adapter.mkdir(`${this.app.vault.configDir}/${CACHE_ROOT}/devices`);
		} catch {
			// 目录已存在
		}
		try {
			await adapter.mkdir(this.cacheDir);
		} catch {
			// 目录已存在
		}
	}

	/**
	 * 一次性迁移旧版本（0.5.15 及之前）写在缓存根目录 / vaultIdentifier 子目录下的
	 * pending/hash 缓存到本机 devices/<deviceId>/ 目录。仅在目标文件不存在时迁移，
	 * 迁移后删除旧文件，避免旧数据被同步到其它电脑时重复生效。
	 */
	private async migrateLegacyCache() {
		const base = `${this.app.vault.configDir}/${CACHE_ROOT}`;
		const legacyDirs = [base, cacheDirFor(this.app.vault.configDir, this.device.getDeviceId())];
		for (const name of [PENDING_CACHE_FILENAME, HASH_CACHE_FILENAME]) {
			const target = `${this.cacheDir}/${name}`;
			if (await this.adapterExists(target)) continue;
			for (const dir of legacyDirs) {
				if (dir === this.cacheDir) continue;
				const src = `${dir}/${name}`;
				if (!(await this.adapterExists(src))) continue;
				try {
					const content = await this.app.vault.adapter.read(src);
					await this.app.vault.adapter.write(target, content);
					await this.app.vault.adapter.remove(src);
				} catch (err) {
					logError("migrate legacy cache failed", err);
				}
				break;
			}
		}
	}

	private async adapterExists(path: string): Promise<boolean> {
		try {
			return await this.app.vault.adapter.exists(path);
		} catch {
			return false;
		}
	}

	updateSettings(settings: GinkgoBackupSettings) {
		this.settings = settings;
		this.setupAutoBackup();
	}

	teardown() {
		if (this.modifyEventRef) {
			this.app.vault.offref(this.modifyEventRef);
			this.modifyEventRef = undefined;
		}
		// 取消未触发的防抖定时器，避免插件卸载后仍执行缓存写入或推送。
		this.debouncedSavePending?.cancel();
		this.debouncedStagingPush?.cancel();
	}

	async persist() {
		await this.saveHashCache();
		if (this.pendingModifiedFiles.size > 0) {
			await this.savePendingCache();
		}
	}

	setupAutoBackup() {
		if (this.modifyEventRef) {
			this.app.vault.offref(this.modifyEventRef);
			this.modifyEventRef = undefined;
		}
		// 设置更新（含保存任意设置项）都会走到这里重建防抖推送。若此刻仍有
		// 待推送文件，先立即冲刷一次：直接 cancel 会把已调度的推送静默丢弃，
		// 该批修改只能等下次编辑或最长 1 小时的全量备份兜底。冲刷在集合清空
		// 后进行，旧定时器即便随后触发也会因空集合直接返回，不会重复推送。
		if (this.settings.stagingPushOnSave
			&& this.pendingModifiedFiles.size > 0
			&& this.getVaultSourceId() !== 0) {
			void this.stagingPushPendingFiles();
		}
		// 取消上一轮防抖定时器，避免调整防抖时间时旧定时器按旧延迟误触发推送。
		this.debouncedStagingPush?.cancel();

		this.debouncedStagingPush = debounce(
			async () => {
				const sourceId = this.getVaultSourceId();
				if (sourceId === 0) return;
				if (this.settings.stagingPushOnSave) {
					await this.stagingPushPendingFiles();
				}
			},
			this.settings.autoBackupDebounceSec * 1000
		);

		if (this.settings.stagingPushOnSave) {
			this.modifyEventRef = this.app.vault.on("modify", async (file) => {
				if (!(file instanceof TFile)) return;
				if (isPathExcluded(file.path, this.settings.excludePaths)) return;
				if (!this.isWatchedExtension(file)) return;
				if (await this.isLargeFile(file)) {
					new Notice(t("notice.largeFileSkipped", { name: file.name, size: formatBytes(this.settings.largeFileThresholdBytes) }), 5000);
					return;
				}
				if (!(await this.hasContentChanged(file))) return;
				this.pendingModifiedFiles.add(file.path);
				if (this.debouncedSavePending) {
					this.debouncedSavePending();
				}
				if (this.debouncedStagingPush) {
					this.debouncedStagingPush();
				}
			});
			this.registerEvent(this.modifyEventRef);
		}
	}

	private isWatchedExtension(file: TFile): boolean {
		return this.settings.watchExtensions.includes(file.extension);
	}

	private async isLargeFile(file: TFile): Promise<boolean> {
		try {
			const stat = await this.app.vault.adapter.stat(file.path);
			return (stat?.size ?? 0) > this.settings.largeFileThresholdBytes;
		} catch (err) {
			logError("stat file failed", err);
			return false;
		}
	}

	private async contentHash(str: string): Promise<string> {
		const data = new TextEncoder().encode(str);
		const hashBuffer = await crypto.subtle.digest("SHA-256", data);
		const hashArray = Array.from(new Uint8Array(hashBuffer));
		return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
	}

	private async hasContentChanged(file: TFile): Promise<boolean> {
		try {
			const content = await this.app.vault.read(file);
			const hash = await this.contentHash(content);
			const lastHash = this.lastPushedHashes.get(file.path);
			if (!lastHash) {
				// 首见文件（缓存丢失或从未即时推送过）：视为已变更。
				// 否则首次编辑不入 pending，最坏要等最长 1 小时的兜底
				// 全量备份才被收走。同时记录基线，后续编辑正常比对。
				this.lastPushedHashes.set(file.path, hash);
				return true;
			}
			if (hash === lastHash) return false;
			this.lastPushedHashes.set(file.path, hash);
			return true;
		} catch (err) {
			logError("hasContentChanged failed", err);
			return true;
		}
	}

	private isBinaryFile(file: TFile): boolean {
		const binaryExtensions = new Set(["png", "jpg", "jpeg", "gif", "bmp", "svg", "webp", "ico", "pdf", "mp3", "wav", "ogg", "m4a", "flac", "mp4", "webm", "mov", "zip", "gz", "tar", "7z", "rar"]);
		return binaryExtensions.has(file.extension.toLowerCase());
	}

	private async encodeFileContent(file: TFile): Promise<string> {
		if (this.isBinaryFile(file)) {
			const data = await this.app.vault.readBinary(file);
			return encodeBinary(data);
		}
		const content = await this.app.vault.read(file);
		return encodeText(content);
	}

	async stagingPushPendingFiles() {
		const sourceId = this.getVaultSourceId();
		if (sourceId === 0) return;

		const filePaths = Array.from(this.pendingModifiedFiles);
		this.pendingModifiedFiles.clear();
		await this.clearPendingCache();
		if (filePaths.length === 0) return;

		const files: FilePush[] = [];
		const failedPaths: string[] = [];
		for (const filePath of filePaths) {
			try {
				const file = this.app.vault.getAbstractFileByPath(filePath);
				if (!(file instanceof TFile)) continue;
				if (await this.isLargeFile(file)) {
					new Notice(t("notice.largeFileSkipped", { name: file.name, size: formatBytes(this.settings.largeFileThresholdBytes) }), 5000);
					continue;
				}

				const encoded = await this.encodeFileContent(file);
				const stat = await this.app.vault.adapter.stat(file.path);

				files.push({
					rel_path: file.path.replace(/\\/g, "/"),
					action: "modify",
					content: encoded,
					size: stat?.size ?? 0,
					mtime: (stat?.mtime ?? Date.now()) * 1000,
				});
			} catch (err) {
				logError("encode pending file failed", err);
				failedPaths.push(filePath);
			}
		}

		if (files.length === 0) {
			for (const p of failedPaths) this.pendingModifiedFiles.add(p);
			if (failedPaths.length > 0) await this.savePendingCache();
			return;
		}

		try {
			await this.client.stagingPush({
				source_id: sourceId,
				message: `Obsidian: ${files.length} file${files.length > 1 ? "s" : ""}`,
				files,
				trigger: "api",
			});
			const names = files.map((f) => f.rel_path.split("/").pop()).join(", ");
			new Notice(t("notice.pushSuccess", { count: files.length, names }), 4000);
			await this.saveHashCache();
			if (failedPaths.length > 0) {
				for (const p of failedPaths) this.pendingModifiedFiles.add(p);
				await this.savePendingCache();
			}
		} catch (err) {
			handleError(err, t("error.pushFailed"));
			for (const p of filePaths) this.pendingModifiedFiles.add(p);
			await this.savePendingCache();
		}
	}

	async stagingPushFile(file: TFile) {
		const sourceId = this.getVaultSourceId();
		if (sourceId === 0) {
			new Notice(t("notice.sourceNotConfigured"));
			return;
		}

		if (await this.isLargeFile(file)) {
			new Notice(t("notice.largeFileSkipped", { name: file.name, size: formatBytes(this.settings.largeFileThresholdBytes) }), 5000);
			return;
		}

		try {
			if (!(await this.hasContentChanged(file))) {
				new Notice(t("notice.pushSkipped"));
				return;
			}

			const encoded = await this.encodeFileContent(file);
			const relPath = file.path.replace(/\\/g, "/");
			const stat = await this.app.vault.adapter.stat(file.path);

			const filePush: FilePush = {
				rel_path: relPath,
				action: "modify",
				content: encoded,
				size: stat?.size ?? 0,
				mtime: (stat?.mtime ?? Date.now()) * 1000,
			};

			const result = await this.client.stagingPush({
				source_id: sourceId,
				message: `Obsidian: ${file.name}`,
				files: [filePush],
				trigger: "api",
			});

			new Notice(t("notice.pushFileSuccess", { name: file.name, session: result.session_id.slice(0, 8) }));
			if (!this.isBinaryFile(file)) {
				const content = await this.app.vault.read(file);
				this.lastPushedHashes.set(file.path, await this.contentHash(content));
			}
			await this.saveHashCache();
		} catch (err) {
			handleError(err, t("error.pushFailed"));
		}
	}

	private async savePendingCache() {
		try {
			const data = Array.from(this.pendingModifiedFiles);
			await this.app.vault.adapter.write(this.pendingCachePath, JSON.stringify(data));
		} catch (err) {
			logError("save pending cache failed", err);
		}
	}

	private async loadPendingCache() {
		try {
			const data = await this.app.vault.adapter.read(this.pendingCachePath);
			const parsed: unknown = JSON.parse(data);
			if (Array.isArray(parsed)) {
				for (const p of parsed) {
					if (typeof p === "string" && !isPathExcluded(p, this.settings.excludePaths)) {
						this.pendingModifiedFiles.add(p);
					}
				}
			}
		} catch (err) {
			if (!isENOENT(err)) logError("load pending cache failed", err);
		}
	}

	private async clearPendingCache() {
		try {
			await this.app.vault.adapter.remove(this.pendingCachePath);
		} catch (err) {
			if (!isENOENT(err)) logError("clear pending cache failed", err);
		}
	}

	private async saveHashCache() {
		try {
			const data: Record<string, string> = {};
			for (const [path, hash] of this.lastPushedHashes) {
				const file = this.app.vault.getAbstractFileByPath(path);
				if (file instanceof TFile) {
					data[path] = hash;
				}
			}
			this.lastPushedHashes = new Map(Object.entries(data));
			await this.app.vault.adapter.write(this.hashCachePath, JSON.stringify(data));
		} catch (err) {
			logError("save hash cache failed", err);
		}
	}

	private async loadHashCache() {
		try {
			const data = await this.app.vault.adapter.read(this.hashCachePath);
			const parsed: unknown = JSON.parse(data);
			if (parsed && typeof parsed === "object") {
				const cache = parsed as Record<string, unknown>;
				for (const [path, hash] of Object.entries(cache)) {
					if (typeof hash === "string") {
						this.lastPushedHashes.set(path, hash);
					}
				}
			}
		} catch (err) {
			if (!isENOENT(err)) logError("load hash cache failed", err);
		}
	}
}
