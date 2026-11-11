/**
 * 纯工具函数，不依赖 Obsidian / DOM / Node API。
 * 这些函数可被单元测试覆盖。
 */

// 时间戳单位阈值。
// 旧值 ns>1e15 / µs>1e12 在 2001 年后失效（2026 年微秒 ≈ 1.78e15 > 1e15 会被
// 误判为纳秒，返回 1970 年）。新阈值基于"当前微秒远小于 1e16、当前毫秒远小于 1e13"
// 划定，可支撑到约 2285 年。
export const NS_THRESHOLD = 1e16;
export const US_THRESHOLD = 1e13;
export const NS_TO_MS = 1_000_000;
export const US_TO_MS = 1_000;

// 用于表示"当前版本"的哨兵时间戳（>9000000000000ns 区分历史与当前）
export const SENTINEL_TS_THRESHOLD = 9_000_000_000_000;

// LCS 算法保护阈值，超过则降级到 simple diff，避免 O(m*n) 内存爆炸
export const LCS_FALLBACK_THRESHOLD = 4_000_000;

// base64 分块大小，避免 String.fromCharCode.apply 参数上限
export const BASE64_CHUNK_SIZE = 0x8000;

/**
 * 把服务端返回的时间戳统一转换为 Date。
 * 支持三种单位：纳秒 / 微秒 / 毫秒（按数量级自动判定）。
 */
export function tsToDate(ts: number): Date {
	if (ts > NS_THRESHOLD) return new Date(ts / NS_TO_MS);
	if (ts > US_THRESHOLD) return new Date(ts / US_TO_MS);
	return new Date(ts);
}

/**
 * 判断是否为"当前版本"哨兵时间戳。
 */
export function isSentinelTs(ts: number): boolean {
	return ts > SENTINEL_TS_THRESHOLD;
}

/**
 * 选取有效的快照时间戳：哨兵值回退到 first_seen。
 */
export function effectiveTs(firstSeen: number, lastSeen: number): number {
	return isSentinelTs(lastSeen) ? firstSeen : lastSeen;
}

export function formatBytes(bytes: number): string {
	if (!bytes || isNaN(bytes)) return "0 B";
	const sign = bytes < 0 ? "-" : "";
	const abs = Math.abs(bytes);
	if (abs < 1024) return `${sign}${abs} B`;
	if (abs < 1048576) return `${sign}${(abs / 1024).toFixed(1)} KB`;
	if (abs < 1073741824) return `${sign}${(abs / 1048576).toFixed(1)} MB`;
	return `${sign}${(abs / 1073741824).toFixed(1)} GB`;
}

export function logError(context: string, err: unknown): void {
	const msg = err instanceof Error ? err.message : String(err);
	console.error(`[Ginkgo Backup] ${context}: ${msg}`, err);
}

/**
 * 判断是否为 ENOENT（文件/目录不存在）错误。
 * 首次运行时缓存文件尚未创建，属预期情况，应静默处理。
 */
export function isENOENT(err: unknown): boolean {
	if (err && typeof err === "object" && "code" in err) {
		return (err as { code?: unknown }).code === "ENOENT";
	}
	if (err instanceof Error) {
		return err.message.includes("ENOENT");
	}
	return false;
}

/**
 * 判断路径是否被排除规则命中。采用分段匹配，避免 "notes" 误排除 "notes-archive"。
 * pattern 既匹配路径段（如 ".obsidian"），也匹配文件名前缀（如 ".DS_Store"）。
 */
export function isPathExcluded(filePath: string, patterns: string[]): boolean {
	const normalized = filePath.replace(/\\/g, "/");
	const segments = normalized.split("/");
	for (const pattern of patterns) {
		const p = pattern.replace(/\\/g, "/").trim();
		if (!p) continue;
		// 整段匹配：任一路径段 === pattern
		if (segments.some((seg) => seg === p)) return true;
		// 路径前缀匹配（保留对前缀片段的兼容，如 "sub/folder"）
		if (normalized === p || normalized.startsWith(p + "/")) return true;
	}
	return false;
}

/**
 * 判断路径是否是「vault 内的相对路径」。
 *
 * 正常 TFile.path 一定是相对路径，但 vault 索引里出现过带协议前缀的条目
 * （如 `file:C:/Users/.../笔记.md`）：这种字符串被当成 rel_path 发到服务端后，
 * 服务端会在 `<staging>/files/file:C:\...` 上建目录 —— Windows 不允许路径段
 * 含 `:`，整批推送直接 500，且 pending 队列会在失败后把这条脏数据一直回填，
 * 导致之后每次推送全部失败（本地正常笔记也推不上去）。
 *
 * 因此带盘符/协议前缀、绝对路径、含 `..` 的条目一律视为非法：不再入队，
 * 也不进 payload。跳过它们只是少推一个 vault 外的文件，不会阻塞其它文件。
 */
export function isVaultRelativePath(filePath: string): boolean {
	if (!filePath) return false;
	if (filePath.startsWith("/") || filePath.startsWith("\\")) return false;
	// 盘符（C:）与协议前缀（file: / app: / obsidian:）同属 `scheme:` 形态
	if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(filePath)) return false;
	// Windows 文件名不允许冒号，带冒号的相对路径同样会在服务端建目录失败
	if (/^[A-Za-z]:[\\/]/.test(filePath)) return false;
	if (filePath.includes(":")) return false;
	return !filePath.split(/[\\/]/).some((seg) => seg === ".." || seg === ".");
}

/**
 * 判断 host 是否为 loopback（本机回环）。
 */
export function isLoopbackHost(host: string): boolean {
	return /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])$/i.test(host);
}

/**
 * 判断 host 是否为内网 IP（RFC 1918 私有地址）。
 */
export function isPrivateLanHost(host: string): boolean {
	return (
		/^10\./.test(host) ||
		/^192\.168\./.test(host) ||
		/^172\.(1[6-9]|2\d|3[01])\./.test(host)
	);
}

/**
 * 根据主机名决定默认 scheme：
 * - loopback（127.0.0.1 / localhost）→ https（服务端默认启用 TLS 自签名）
 * - 内网 IP → http（LAN 部署常无 TLS，避免误伤）
 * - 其他（公网域名 / 公网 IP）→ https（避免 Token 明文）
 * 用户若显式在 host 中带 http(s):// 前缀，则以前缀为准（逃生通道）。
 */
export function defaultSchemeForHost(host: string): "http" | "https" {
	if (isLoopbackHost(host)) return "https";
	return isPrivateLanHost(host) ? "http" : "https";
}

/**
 * 安全解析 JSON 文本。解析失败（或输入为空/非字符串）时返回 null，绝不抛错。
 * 用于处理服务端/代理返回的非 JSON 响应（如 Nginx 的
 * "Client sent an HTTP request to an HTTPS server" 纯文本错误）。
 */
export function safeParseJson(text: unknown): unknown {
	if (typeof text !== "string") return null;
	const trimmed = text.trim();
	if (trimmed === "") return null;
	try {
		return JSON.parse(trimmed);
	} catch {
		return null;
	}
}

// 明确的连接层失败特征（错误码/短语），大小写不敏感。
// 列表刻意保持收紧：宽泛的 "fetch"/"connect" 关键词会把服务端错误消息
// （如 "failed to connect to database"）误判为"客户端未运行"。
const CONNECTION_ERROR_PATTERN =
	/net::ERR_CONNECTION_REFUSED|ECONNREFUSED|ENOTFOUND|net::ERR_NAME_NOT_RESOLVED|ETIMEDOUT|ECONNRESET|net::ERR_CONNECTION_RESET|net::ERR_CONNECTION_CLOSED|ENETUNREACH|EHOSTUNREACH|net::ERR_ADDRESS_UNREACHABLE|timed?\s*out|timeout/i;

/**
 * 判定错误消息是否来自明确的连接层失败（拒绝连接 / DNS / 超时等）。
 * requestUrl 网络层失败抛出的错误无结构化 status 字段可用，只能基于
 * 消息文本判定；命中返回 true（可归类为 NETWORK "无法连接"）。
 */
export function classifyNetworkError(message: string): boolean {
	return CONNECTION_ERROR_PATTERN.test(message);
}
