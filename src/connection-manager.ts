import { Notice } from "obsidian";
import { GinkgoBackupClient } from "./api";
import { t } from "./i18n";
import { tsToDate, logError } from "./utils";
import { GinkgoApiError, GinkgoErrorType, type GinkgoBackupSettings, type Source } from "./types";

export type BackupProgress = import("./types").BackupProgress;

// 鉴权失败（401）时的重试退避：重试无意义，等待用户修正 Token。
const AUTH_RETRY_BACKOFF_MS = 60_000;
// 其他错误（网络抖动等）维持快速重试。
const RETRY_INTERVAL_MS = 10_000;
// 进度轮询基础间隔与失败退避阶梯：前 3 次失败维持 3s 快速重试，
// 之后 10s、30s 封顶（指数退避），成功一次即归零。
const PROGRESS_POLL_INTERVAL_MS = 3_000;
const PROGRESS_BACKOFF_10S_MS = 10_000;
const PROGRESS_BACKOFF_30S_MS = 30_000;
// 连续失败到该次数后彻底停止进度轮询（3×3s + 1×10s + 3×30s ≈ 112 秒
// 仍不可达），交由 refreshStatus（每 60s）兜底恢复状态栏；备份完成的
// Notice 由下次用户主动触发备份时恢复。
const PROGRESS_MAX_FAILURES = 8;

export class ConnectionManager {
	client: GinkgoBackupClient;
	settings: GinkgoBackupSettings;
	app: import("obsidian").App;

	connected = false;
	consecutiveFailures = 0;
	vaultSourceId = 0;
	vaultRepoPath = "";

	// 鉴权失败退避状态：为 true 时重试间隔升至 AUTH_RETRY_BACKOFF_MS，
	// 且完整错误只记录一次，避免 401 时无限 10s 重试刷日志。
	private authFailure = false;

	// 进度轮询连续失败计数（成功归零），用于指数退避与最终停止。
	private progressFailures = 0;

	private refreshTimer?: number;
	private progressTimer?: number;
	private statusBarUpdater: (state: string, detail?: string) => void;
	private getVaultPath: () => string;
	private onReconnected?: () => void;
	private persistSettings: () => Promise<void>;

	constructor(
		app: import("obsidian").App,
		settings: GinkgoBackupSettings,
		client: GinkgoBackupClient,
		getVaultPath: () => string,
		statusBarUpdater: (state: string, detail?: string) => void,
		persistSettings: () => Promise<void>,
		onReconnected?: () => void
	) {
		this.app = app;
		this.settings = settings;
		this.client = client;
		this.getVaultPath = getVaultPath;
		this.statusBarUpdater = statusBarUpdater;
		this.persistSettings = persistSettings;
		this.onReconnected = onReconnected;
	}

	updateSettings(settings: GinkgoBackupSettings) {
		this.settings = settings;
	}

	async initialize() {
		const connected = await this.client.isConnected();
		if (connected) {
			this.connected = true;
			this.consecutiveFailures = 0;
			await this.detectSourceId();
			this.statusBarUpdater("connected");
		} else {
			this.connected = false;
			this.statusBarUpdater("disconnected");
		}
	}

	startStatusRefresh() {
		if (this.refreshTimer) window.clearTimeout(this.refreshTimer);
		this.scheduleNextRefresh(this.connected ? this.settings.refreshInterval * 1000 : 10000);
	}

	stopStatusRefresh() {
		if (this.refreshTimer) window.clearTimeout(this.refreshTimer);
		this.refreshTimer = undefined;
	}

	private scheduleNextRefresh(delay: number) {
		this.refreshTimer = window.setTimeout(() => { void this.refreshStatus(); }, delay);
	}

	private async refreshStatus() {
		try {
			const connected = await this.client.isConnected();
			if (!connected) {
				this.connected = false;
				this.consecutiveFailures++;
				// health 本身失败说明是另一类故障（网络断开等），
				// 上一轮的鉴权退避状态已过时，重置以便恢复后重新记录。
				this.authFailure = false;
				this.statusBarUpdater("disconnected");

				if (this.consecutiveFailures === 1 && this.settings.stagingPushOnSave) {
					new Notice(t("notice.autoBackupPaused"), 5000);
				}
				return;
			}

			const wasDisconnected = !this.connected;
			this.connected = true;
			this.consecutiveFailures = 0;
			this.authFailure = false;

			const progressArr = await this.client.getProgress();
			const progress = Array.isArray(progressArr) ? progressArr[0] : progressArr;

			// 重连补推必须在 getProgress（鉴权端点）成功之后触发：
			// health 是公开端点，Token 无效时 connected 也会翻转，若在
			// getProgress 之前触发，pending 推送会每 60s 401 一次并弹
			// 失败 Notice。getProgress 成功说明鉴权真正可用。
			if (wasDisconnected && this.onReconnected) {
				this.onReconnected();
			}

			if (progress && progress.phase && progress.phase !== "complete" && progress.phase !== "error" && progress.phase !== "cancelled") {
				const pct = progress.total_files > 0
					? Math.round((progress.processed_files / progress.total_files) * 100)
					: 0;
				this.statusBarUpdater("backing_up", `${pct}%`);
				return;
			}

			if (this.vaultSourceId > 0) {
				const sources = await this.client.getSources();
				const vaultSource = sources.find((s) => s.id === this.vaultSourceId);
				if (vaultSource) {
					const fileCount = vaultSource.file_count ?? 0;
					const lastBackup = vaultSource.last_backup > 0
						? this.formatRelativeTime(tsToDate(vaultSource.last_backup))
						: t("status.never");
					this.statusBarUpdater("connected", t("status.fileCount", { count: fileCount, time: lastBackup }));
					return;
				}
			}

			this.statusBarUpdater("connected");
		} catch (err) {
			const isAuthError = err instanceof GinkgoApiError && err.type === GinkgoErrorType.AUTH;
			this.connected = false;
			this.statusBarUpdater("disconnected");
			if (isAuthError) {
				// 鉴权失败重试无意义：完整错误只记录一次，后续静默退避。
				if (!this.authFailure) {
					logError("refresh status failed (auth)", err);
					this.authFailure = true;
				}
			} else {
				this.authFailure = false;
				logError("refresh status failed", err);
			}
		} finally {
			const delay = this.connected
				? this.settings.refreshInterval * 1000
				: this.authFailure
					? AUTH_RETRY_BACKOFF_MS
					: RETRY_INTERVAL_MS;
			this.scheduleNextRefresh(delay);
		}
	}

	async detectSourceId() {
		if (this.settings.sourceId > 0) {
			this.vaultSourceId = this.settings.sourceId;
			try {
				const source = await this.client.getSourceById(this.vaultSourceId);
				if (source && source.repo_paths.length > 0) {
					this.vaultRepoPath = source.repo_paths[0];
				}
			} catch (err) {
				logError("detect source by id failed", err);
			}
			return;
		}

		const vaultPath = this.getVaultPath();
		if (!vaultPath) return;

		try {
			const source = await this.client.findSourceByPath(vaultPath);
			if (source) {
				this.vaultSourceId = source.id;
				this.vaultRepoPath = source.repo_paths.length > 0 ? source.repo_paths[0] : "";
				this.settings.sourceId = source.id;
				await this.persistSettings();
			}
		} catch (err) {
			logError("find source by path failed", err);
		}
	}

	async setupSource(repoPaths?: string[]): Promise<Source | null> {
		const vaultPath = this.getVaultPath();
		if (!vaultPath) {
			new Notice(t("notice.noVaultPath"));
			return null;
		}
		if (!repoPaths || repoPaths.length === 0) {
			new Notice(t("notice.selectRepoFirst"));
			return null;
		}

		const vaultName = this.app.vault.getName();
		new Notice(t("notice.configuringSource"));

		try {
			const source = await this.client.ensureSourceExists(
				vaultPath,
				vaultName,
				repoPaths,
				this.settings.excludePaths
			);
			if (source) {
				this.vaultSourceId = source.id;
				this.vaultRepoPath = source.repo_paths.length > 0 ? source.repo_paths[0] : "";
				this.settings.sourceId = source.id;
				const repoList = (source.repo_paths || []).join(", ");
				new Notice(t("notice.sourceConfigured", { name: vaultName, repos: repoList }), 6000);
				this.statusBarUpdater("connected");
			} else {
				new Notice(t("notice.createSourceFailed"));
			}
			return source;
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			new Notice(t("error.configureSourceFailed") + " — " + msg);
			return null;
		}
	}

	startProgressPolling() {
		if (this.progressTimer) window.clearTimeout(this.progressTimer);
		this.progressTimer = undefined;
		// 新一轮备份会话：重置失败计数，从基础间隔开始轮询。
		this.progressFailures = 0;
		this.pollProgress();
	}

	private pollProgress(delayMs: number = PROGRESS_POLL_INTERVAL_MS) {
		this.progressTimer = window.setTimeout(() => {
			void (async () => {
				try {
					const progress = await this.client.getProgress(this.vaultSourceId) as BackupProgress;
					this.progressFailures = 0;
					if (!progress || progress.phase === "complete" || progress.phase === "error" || progress.phase === "cancelled") {
						this.progressTimer = undefined;

						if (progress?.phase === "complete") {
							new Notice(t("notice.backupComplete"));
							this.statusBarUpdater("connected");
						} else if (progress?.phase === "error") {
							new Notice(t("notice.backupError"));
							this.statusBarUpdater("error");
						} else {
							this.statusBarUpdater("connected");
						}
						return;
					}

					const pct = progress.total_files > 0
						? Math.round((progress.processed_files / progress.total_files) * 100)
						: 0;
					this.statusBarUpdater("backing_up", `${pct}%`);
					this.pollProgress();
				} catch (err) {
					logError("progress polling failed", err);
					this.progressFailures++;
					if (this.progressFailures >= PROGRESS_MAX_FAILURES) {
						// 长时间不可达（约 2.5 分钟退避后仍失败）：停止本会话的
						// 进度轮询，交由 refreshStatus 兜底刷新状态栏，避免
						// 无限后台重试。用户再次触发备份时会重启轮询。
						this.progressTimer = undefined;
						return;
					}
					// 前 3 次失败维持 3s 快速重试，之后 10s、30s 封顶指数退避。
					const backoff = this.progressFailures <= 3
						? PROGRESS_POLL_INTERVAL_MS
						: this.progressFailures === 4
							? PROGRESS_BACKOFF_10S_MS
							: PROGRESS_BACKOFF_30S_MS;
					this.pollProgress(backoff);
				}
			})();
		}, delayMs);
	}

	stopProgressPolling() {
		if (this.progressTimer) window.clearTimeout(this.progressTimer);
		this.progressTimer = undefined;
	}

	private formatRelativeTime(date: Date): string {
		const now = new Date();
		const diffMs = now.getTime() - date.getTime();
		const diffMins = Math.floor(diffMs / 60000);
		if (diffMins < 1) return t("time.justNow");
		if (diffMins < 60) return t("time.minutesAgo", { count: diffMins });
		const diffHours = Math.floor(diffMins / 60);
		if (diffHours < 24) return t("time.hoursAgo", { count: diffHours });
		const diffDays = Math.floor(diffHours / 24);
		return t("time.daysAgo", { count: diffDays });
	}
}
