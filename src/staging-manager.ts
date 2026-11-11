import { Notice, TFile, debounce, type EventRef, type Debouncer } from "obsidian";
import { GinkgoBackupClient } from "./api";
import { encodeText, encodeBinary } from "./encoding";
import { t } from "./i18n";
import { formatBytes, logError, isPathExcluded, isVaultRelativePath } from "./utils";
import { handleError } from "./ui-utils";
import type { GinkgoBackupSettings, FilePush } from "./types";
import { sanitizeDeviceId, type DeviceStore } from "./device-store";

// 缓存存于本机 localStorage（见 device-store.ts）：不落 vault，不随 OneDrive 等同步走。
const PENDING_CACHE_NAME = "pending";
const HASH_CACHE_NAME = "hashCache";

// 0.5.16 及之前版本把缓存写在 vault 内的这些位置，升级时一次性迁入 localStorage。
const LEGACY_PENDING_FILENAME = "pending.json";
const LEGACY_HASH_CACHE_FILENAME = "hash-cache.json";
const CACHE_ROOT = "plugins/ginkgo-backup";

/**
 * 旧版（0.5.16 及之前）本机缓存目录：`<configDir>/plugins/ginkgo-backup/devices/<deviceId>/`。
 *
 * 注意：不硬编码 `.obsidian`，因为配置目录位置可被 Obsidian 自定义（见官方插件规范）。
 */
function legacyDeviceCacheDir(configDir: string, deviceId: string): string {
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

	async initialize() {
		this.debouncedSavePending = debounce(() => this.savePendingCache(), 5000);
		await this.migrateLegacyCacheFiles();
		await this.loadHashCache();
		await this.loadPendingCache();
		// 必须在此初始化防抖推送与 modify 监听；否则仅在用户改设置时才会通过
		// updateSettings() 间接触发，导致插件启动后即时推送完全不生效。
		this.setupAutoBackup();
	}

	private get legacyBaseDir(): string {
		return `${this.app.vault.configDir}/${CACHE_ROOT}`;
	}

	private get legacyDeviceDir(): string {
		return legacyDeviceCacheDir(this.app.vault.configDir, this.device.getDeviceId());
	}

	/**
	 * 一次性迁移（0.5.16 → 0.5.17）：把旧版写在 vault 内的 pending/hash 缓存文件
	 * 读入本机 localStorage，随后删除本机 deviceId 目录，让设备私有数据彻底不落 vault。
	 *
	 * 只清理本机自己的目录：删其它设备的目录会经 OneDrive 同步到那台电脑，
	 * 可能误删它仍在使用的缓存。其它设备的目录会在各自升级时各自清理。
	 */
	private async migrateLegacyCacheFiles() {
		if (this.device.getCache(PENDING_CACHE_NAME) === null && this.device.getCache(HASH_CACHE_NAME) === null) {
			await this.importLegacyCacheFile(LEGACY_HASH_CACHE_FILENAME, HASH_CACHE_NAME);
			await this.importLegacyCacheFile(LEGACY_PENDING_FILENAME, PENDING_CACHE_NAME);
		}
		await this.removeLegacyCacheFiles();
	}

	private async importLegacyCacheFile(filename: string, cacheName: string) {
		const candidates = [`${this.legacyDeviceDir}/${filename}`, `${this.legacyBaseDir}/${filename}`];
		for (const src of candidates) {
			try {
				if (!(await this.app.vault.adapter.exists(src))) continue;
				this.device.setCache(cacheName, await this.app.vault.adapter.read(src));
				return;
			} catch (err) {
				logError("import legacy cache failed", err);
			}
		}
	}

	private async removeLegacyCacheFiles() {
		for (const filename of [LEGACY_PENDING_FILENAME, LEGACY_HASH_CACHE_FILENAME]) {
			const path = `${this.legacyDeviceDir}/${filename}`;
			try {
				if (await this.app.vault.adapter.exists(path)) {
					await this.app.vault.adapter.remove(path);
				}
			} catch (err) {
				logError("remove legacy cache failed", err);
			}
		}
		// 本机目录清空后移除之；仍留有其它设备的目录时移除会失败，忽略即可。
		try {
			await this.app.vault.adapter.rmdir(this.legacyDeviceDir, false);
		} catch {
			// 目录不存在或非空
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
				if (!isVaultRelativePath(file.path)) {
					// 带 file:/盘符前缀的异常条目：入队就会毒化整批推送（见 utils.isVaultRelativePath）
					logError("skip non-vault path in modify event", file.path);
					return;
				}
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
				if (!isVaultRelativePath(filePath)) {
					// 脏条目直接丢弃：它推不上去，留着只会让每轮推送都整批 500
					logError("drop non-vault path from pending", filePath);
					continue;
				}
				const file = this.app.vault.getAbstractFileByPath(filePath);
				if (!(file instanceof TFile)) continue;
				if (!isVaultRelativePath(file.path)) {
					logError("drop non-vault TFile from pending", file.path);
					continue;
				}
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

		if (!isVaultRelativePath(file.path)) {
			logError("refuse to push non-vault file", file.path);
			new Notice(t("notice.nonVaultFile", { path: file.path }), 6000);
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
			this.device.setCache(PENDING_CACHE_NAME, JSON.stringify(Array.from(this.pendingModifiedFiles)));
		} catch (err) {
			logError("save pending cache failed", err);
		}
	}

	private async loadPendingCache() {
		try {
			const data = this.device.getCache(PENDING_CACHE_NAME);
			if (!data) return;
			const parsed: unknown = JSON.parse(data);
			if (Array.isArray(parsed)) {
				for (const p of parsed) {
					if (typeof p !== "string") continue;
					if (!isVaultRelativePath(p)) {
						// 历史脏数据（如 `file:C:/...`）在加载时即剔除，避免继续毒化推送
						logError("drop non-vault path while loading pending", p);
						continue;
					}
					if (!isPathExcluded(p, this.settings.excludePaths)) {
						this.pendingModifiedFiles.add(p);
					}
				}
			}
		} catch (err) {
			logError("load pending cache failed", err);
		}
	}

	private async clearPendingCache() {
		this.device.removeCache(PENDING_CACHE_NAME);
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
			this.device.setCache(HASH_CACHE_NAME, JSON.stringify(data));
		} catch (err) {
			logError("save hash cache failed", err);
		}
	}

	private async loadHashCache() {
		try {
			const data = this.device.getCache(HASH_CACHE_NAME);
			if (!data) return;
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
			logError("load hash cache failed", err);
		}
	}
}
