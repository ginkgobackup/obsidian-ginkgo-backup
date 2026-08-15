/**
 * Robust UTF-8 / binary <-> base64 helpers that avoid the legacy
 * `unescape(encodeURIComponent(...))` trick and handle large buffers
 * without overflowing the string concatenation or `Function.prototype.apply`
 * argument limits.
 */

// 显式 .ts 后缀：Node --experimental-strip-types 的 ESM 解析不支持无扩展名
// import（esbuild 打包同样兼容），使本文件可被 node:test 直接加载。
import { BASE64_CHUNK_SIZE } from "./utils.ts";

function uint8ToBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.byteLength; i += BASE64_CHUNK_SIZE) {
		const chunk = bytes.subarray(i, i + BASE64_CHUNK_SIZE);
		binary += String.fromCharCode.apply(null, chunk as unknown as number[]);
	}
	return btoa(binary);
}

function base64ToUint8(base64: string): Uint8Array {
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

export function encodeText(text: string): string {
	const bytes = new TextEncoder().encode(text);
	return uint8ToBase64(bytes);
}

export function decodeText(base64: string): string {
	const bytes = base64ToUint8(base64);
	return new TextDecoder().decode(bytes);
}

export function encodeBinary(buffer: ArrayBuffer | Uint8Array): string {
	return uint8ToBase64(buffer instanceof ArrayBuffer ? new Uint8Array(buffer) : buffer);
}

export function tryDecodeText(base64: string): { text: string; ok: boolean } {
	try {
		return { text: decodeText(base64), ok: true };
	} catch {
		return { text: "", ok: false };
	}
}
