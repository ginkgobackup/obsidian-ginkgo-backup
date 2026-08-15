/**
 * 与 Obsidian UI 相关的工具函数（依赖 Notice），单独文件以便纯 utils 可被单元测试覆盖。
 */
import { Notice } from "obsidian";
import { t } from "./i18n";
import { GinkgoApiError, GinkgoErrorType } from "./types";

/**
 * 把 GinkgoApiError 映射为按当前界面语言本地化的用户可读消息。
 * 错误码（GinkgoErrorType）由错误对象携带，文案在这里走 i18n t()，
 * 避免英文用户看到硬编码中文错误；BAD_REQUEST / SERVER 附加原始
 * message 便于定位问题。
 */
export function ginkgoErrorMessage(err: GinkgoApiError): string {
	switch (err.type) {
		case GinkgoErrorType.NETWORK:
			return t("error.network");
		case GinkgoErrorType.AUTH:
			return t("error.auth");
		case GinkgoErrorType.NOT_FOUND:
			return t("error.notFound");
		case GinkgoErrorType.RATE_LIMITED:
			return t("error.rateLimited");
		case GinkgoErrorType.BAD_REQUEST:
			return t("error.badRequest", { message: err.message });
		case GinkgoErrorType.SERVER:
			return t("error.server", { message: err.message });
		default:
			return err.message;
	}
}

export function handleError(err: unknown, prefix: string): void {
	if (err instanceof GinkgoApiError) {
		new Notice(`Ginkgo: ${prefix} — ${ginkgoErrorMessage(err)}`, 8000);
	} else {
		const msg = err instanceof Error ? err.message : String(err);
		new Notice(`Ginkgo: ${prefix} — ${msg}`, 8000);
	}
}
