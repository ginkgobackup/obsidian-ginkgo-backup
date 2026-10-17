import { DEFAULT_DEVICE_SETTINGS, type DeviceSettings } from "./types";
import { logError } from "./utils";

/**
 * 把任意标识符净化为可用于 localStorage key / 目录名的安全字符串。
 * 迁移旧 vaultIdentifier 与生成 deviceId 共用同一套规则，
 * 以保证旧缓存目录名与新 devices/<deviceId> 目录名可对应。
 */
export function sanitizeDeviceId(value: string): string {
	return (value || "").replace(/[^A-Za-z0-9_-]/g, "_");
}

/**
 * 由 vault 绝对路径派生一个稳定的短键（djb2 → base36）。
 * 用于给 localStorage key 命名空间隔离：同一台电脑上有多个 vault 时，
 * 各自的设备私有状态互不干扰。
 */
export function vaultKeyFor(vaultPath: string): string {
	const normalized = (vaultPath || "vault").replace(/\\/g, "/").toLowerCase();
	let hash = 5381;
	for (let i = 0; i < normalized.length; i++) {
		hash = (((hash << 5) + hash) + normalized.charCodeAt(i)) >>> 0;
	}
	return hash.toString(36);
}

/**
 * 生成本机设备标识：桌面端优先用主机名 + 4 位随机后缀（便于人工辨认），
 * 取不到主机名时退化为纯随机。生成后持久化，不再变化。
 */
export function generateDeviceId(): string {
	let host = "";
	try {
		const os = require("os") as typeof import("os");
		if (typeof os.hostname === "function") host = os.hostname();
	} catch {
		host = "";
	}
	const suffix = Math.random().toString(36).slice(2, 6);
	const safe = sanitizeDeviceId(host).slice(0, 24);
	return safe ? `${safe}-${suffix}` : `device-${suffix}`;
}

/**
 * 旧 data.json 中用于"一次性播种"设备私有状态的字段。
 * 只在升级后首次运行（localStorage 为空）时使用，之后本机数据以 localStorage 为准。
 */
export interface DeviceStoreSeed {
	apiHost?: string;
	apiPort?: number;
	apiToken?: string;
	sourceId?: number;
	deviceId?: string;
}

/**
 * 设备私有状态存储：apiHost / apiPort / apiToken / sourceId、deviceId，
 * 以及 pending / hash 等设备私有缓存。
 *
 * 为什么不放在 data.json 或 vault 内的文件？它们都位于 vault 内，会被 OneDrive
 * 等同步工具推到其它电脑，导致 sourceId / token 串台、缓存互相覆盖。
 * 这里统一改用 Obsidian 的 localStorage（Electron 存于本机用户目录，
 * 不在 vault 内，不随同步走）。
 */
export class DeviceStore {
	private vaultKey: string;
	private deviceKey: string;
	private deviceIdKey: string;
	private deviceId = "";
	private settings: DeviceSettings = { ...DEFAULT_DEVICE_SETTINGS };

	constructor(vaultPath: string) {
		this.vaultKey = vaultKeyFor(vaultPath);
		this.deviceKey = `ginkgo.${this.vaultKey}.device`;
		this.deviceIdKey = `ginkgo.${this.vaultKey}.deviceId`;
	}

	/**
	 * 从 localStorage 读取设备私有状态与 deviceId。
	 * 首次升级（localStorage 为空）时用旧 data.json 字段播种一次。
	 */
	load(seed?: DeviceStoreSeed) {
		const raw = this.readItem(this.deviceKey);
		if (raw) {
			this.settings = this.parseSettings(raw);
		} else if (seed) {
			this.settings = {
				apiHost: this.validHost(seed.apiHost, DEFAULT_DEVICE_SETTINGS.apiHost),
				apiPort: this.validPort(seed.apiPort, DEFAULT_DEVICE_SETTINGS.apiPort),
				apiToken: typeof seed.apiToken === "string" ? seed.apiToken : "",
				sourceId: typeof seed.sourceId === "number" && seed.sourceId > 0 ? seed.sourceId : 0,
			};
			this.persistSettings();
		}

		const storedId = this.readItem(this.deviceIdKey);
		if (storedId) {
			this.deviceId = storedId;
		} else if (seed?.deviceId) {
			this.deviceId = sanitizeDeviceId(seed.deviceId) || generateDeviceId();
			this.persistDeviceId();
		} else {
			this.deviceId = generateDeviceId();
			this.persistDeviceId();
		}
	}

	get(): DeviceSettings {
		return this.settings;
	}

	getDeviceId(): string {
		return this.deviceId;
	}

	/** 就地更新（保留对象引用，供 ConnectionManager 等长持引用方读取最新值）。 */
	update(patch: Partial<DeviceSettings>) {
		Object.assign(this.settings, patch);
		this.persistSettings();
	}

	/** 读取设备私有缓存（JSON 字符串或 null）。 */
	getCache(name: string): string | null {
		return this.readItem(this.cacheKey(name));
	}

	/** 写入设备私有缓存。 */
	setCache(name: string, value: string) {
		this.writeItem(this.cacheKey(name), value);
	}

	/** 删除设备私有缓存。 */
	removeCache(name: string) {
		try {
			localStorage.removeItem(this.cacheKey(name));
		} catch (err) {
			logError("remove device cache failed", err);
		}
	}

	private cacheKey(name: string): string {
		return `ginkgo.${this.vaultKey}.cache.${name}`;
	}

	private validHost(value: unknown, fallback: string): string {
		return typeof value === "string" && value ? value : fallback;
	}

	private validPort(value: unknown, fallback: number): number {
		return typeof value === "number" && value > 0 && value < 65536 ? value : fallback;
	}

	private parseSettings(raw: string): DeviceSettings {
		try {
			const parsed = JSON.parse(raw) as Partial<DeviceSettings>;
			return {
				apiHost: this.validHost(parsed.apiHost, DEFAULT_DEVICE_SETTINGS.apiHost),
				apiPort: this.validPort(parsed.apiPort, DEFAULT_DEVICE_SETTINGS.apiPort),
				apiToken: typeof parsed.apiToken === "string" ? parsed.apiToken : "",
				sourceId: typeof parsed.sourceId === "number" && parsed.sourceId > 0 ? parsed.sourceId : 0,
			};
		} catch (err) {
			logError("parse device settings failed", err);
			return { ...DEFAULT_DEVICE_SETTINGS };
		}
	}

	private persistSettings() {
		this.writeItem(this.deviceKey, JSON.stringify(this.settings));
	}

	private persistDeviceId() {
		this.writeItem(this.deviceIdKey, this.deviceId);
	}

	private readItem(key: string): string | null {
		try {
			return localStorage.getItem(key);
		} catch (err) {
			logError("read device store failed", err);
			return null;
		}
	}

	private writeItem(key: string, value: string) {
		try {
			localStorage.setItem(key, value);
		} catch (err) {
			logError("write device store failed", err);
		}
	}
}
