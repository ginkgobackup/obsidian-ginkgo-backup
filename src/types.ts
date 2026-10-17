export interface Repository {
	id: number;
	path: string;
	display_name: string;
	type: string;
	encrypted: boolean;
}

/**
 * 可同步的偏好设置（存于 vault 内的 data.json，多设备同步无碍）。
 * 设备私有状态（apiHost/apiPort/apiToken/sourceId）已移出，见 {@link DeviceSettings}。
 */
export interface GinkgoBackupSettings {
	refreshInterval: number;
	showStatusBar: boolean;
	autoBackupDebounceSec: number;
	stagingPushOnSave: boolean;
	excludePaths: string[];
	watchExtensions: string[];
	language: "auto" | "zh-CN" | "en";
	largeFileThresholdBytes: number;
	setupGuideSeen: boolean;
}

export const DEFAULT_SETTINGS: GinkgoBackupSettings = {
	refreshInterval: 60,
	showStatusBar: true,
	autoBackupDebounceSec: 30,
	stagingPushOnSave: true,
	excludePaths: [".trash", ".DS_Store"],
	watchExtensions: ["md", "canvas", "base", "json", "css"],
	language: "auto",
	largeFileThresholdBytes: 5 * 1024 * 1024,
	setupGuideSeen: false,
};

/**
 * 设备私有设置：每台电脑各不相同，存于本机 localStorage（不随 vault 同步），
 * 避免同一个 Vault 在多台电脑同步时互相串台。
 */
export interface DeviceSettings {
	apiHost: string;
	apiPort: number;
	apiToken: string;
	sourceId: number;
}

export const DEFAULT_DEVICE_SETTINGS: DeviceSettings = {
	apiHost: "127.0.0.1",
	apiPort: 9275,
	apiToken: "",
	sourceId: 0,
};

export interface HealthResponse {
	status: string;
	version: string;
}

export interface StatusResponse {
	source_count: number;
	enabled_count: number;
	snapshot_count: number;
	storage_used: number;
	backup_running: boolean;
}

export interface Source {
	id: number;
	path: string;
	name: string;
	enabled: boolean;
	schedule: string;
	excludes: string[];
	watch_mode: string;
	last_backup: number;
	file_count: number;
	total_bytes: number;
	repo_paths: string[];
	created_at: number;
	updated_at: number;
}

export interface Snapshot {
	id: number;
	source_id: number;
	timestamp: number;
	file_count: number;
	dir_count: number;
	deleted_count: number;
	total_size: number;
	new_files: number;
	changed_files: number;
	new_bytes: number;
	duration_ms: number;
	status: string;
	tags: string[];
	created_at: number;
}

export interface SnapshotPage {
	items: Snapshot[];
	total: number;
	has_more: boolean;
}

export interface FileHistoryEntry {
	first_seen: number;
	last_seen: number;
	size: number;
	content_hash: string;
	size_delta: number;
	is_deleted: boolean;
}

export interface DirectoryEntry {
	name: string;
	type: string;
	size: number;
	hash: string;
	mtime: number;
	path: string;
	is_deleted: boolean;
	file_count: number;
	dir_count: number;
	total_size: number;
}

export interface DirectoryPage {
	entries: DirectoryEntry[];
	total: number;
	has_more: boolean;
}

export interface BackupProgress {
	source_id: number;
	source_name: string;
	phase: string;
	total_files: number;
	processed_files: number;
	total_bytes: number;
	processed_bytes: number;
	current_file: string;
	bytes_per_second: number;
	estimated_eta_sec: number;
	errors: number;
	skipped_files: number;
}

export interface StagingRequest {
	source_id: number;
	message: string;
	files: FilePush[];
	trigger?: string;
}

export interface FilePush {
	rel_path: string;
	action: "add" | "modify" | "delete";
	content?: string;
	size?: number;
	mode?: number;
	mtime?: number;
}

export interface StagingResult {
	session_id: string;
	status: string;
	file_count: number;
	total_size: number;
}

export interface StagingSession {
	id: string;
	source_id: number;
	source_name: string;
	status: "pending" | "staged" | "running" | "completed" | "failed";
	trigger: string;
	message: string;
	staged_at: number;
	started_at: number;
	finished_at: number;
	file_count: number;
	total_bytes: number;
	retry_count: number;
	max_retries: number;
	error_message: string;
}

export interface HistoryDiff {
	source_id: number;
	path: string;
	diff_type: "unchanged" | "modified" | "deleted" | "restored";
	old: FileHistoryEntry | null;
	new: FileHistoryEntry | null;
	size_delta: number;
}

export enum GinkgoErrorType {
	NETWORK = "network",
	AUTH = "auth",
	NOT_FOUND = "not_found",
	RATE_LIMITED = "rate_limited",
	BAD_REQUEST = "bad_request",
	SERVER = "server",
	UNKNOWN = "unknown",
}

export class GinkgoApiError extends Error {
	readonly type: GinkgoErrorType;
	readonly statusCode: number;
	readonly code: string;

	constructor(type: GinkgoErrorType, message: string, statusCode: number = 0, code: string = "") {
		super(message);
		this.name = "GinkgoApiError";
		this.type = type;
		this.statusCode = statusCode;
		this.code = code;
	}
}
