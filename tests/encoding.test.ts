// encoding 编解码 round-trip 单测，使用 Node.js 内置 test runner 运行：`npm test`
// 覆盖：中文 / emoji / 二进制 / base64 分块边界。

import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeText, decodeText, encodeBinary, tryDecodeText } from "../src/encoding.ts";
import { BASE64_CHUNK_SIZE } from "../src/utils.ts";

// 中文与 emoji round-trip
test("encodeText/decodeText: 中文 round-trip", () => {
	const text = "# 笔记\nGinkgo Backup 时间线：备份、恢复与版本对比。";
	assert.equal(decodeText(encodeText(text)), text);
});

test("encodeText/decodeText: emoji（4 字节 UTF-8 / 代理对）round-trip", () => {
	const text = "🦎银杏🌿备份⏱️\n👨‍👩‍👧‍👦 family emoji（含 ZWJ 序列）";
	assert.equal(decodeText(encodeText(text)), text);
});

test("encodeText/decodeText: 空字符串与纯 ASCII", () => {
	assert.equal(decodeText(encodeText("")), "");
	assert.equal(decodeText(encodeText("hello ginkgo backup")), "hello ginkgo backup");
});

// base64 分块边界（uint8ToBase64 按 BASE64_CHUNK_SIZE 分块拼接）
test("encodeText: 跨分块边界的长文本 round-trip", () => {
	// 构造超过 BASE64_CHUNK_SIZE 的多字节文本，确保分块路径被触发
	const unit = "银杏 backup 🌿"; // 混合 3 字节与 4 字节 UTF-8 序列
	const repeat = Math.ceil((BASE64_CHUNK_SIZE * 2) / unit.length) + 10;
	const text = unit.repeat(repeat);
	assert.ok(text.length * 3 > BASE64_CHUNK_SIZE); // UTF-8 字节数必然超过分块
	assert.equal(decodeText(encodeText(text)), text);
});

test("encodeText: 恰好落在分块边界（0x8000 / ±1 字节）round-trip", () => {
	// 单字节字符可精确控制字节数
	for (const n of [BASE64_CHUNK_SIZE - 1, BASE64_CHUNK_SIZE, BASE64_CHUNK_SIZE + 1]) {
		const text = "a".repeat(n);
		assert.equal(decodeText(encodeText(text)), text, `length=${n}`);
	}
});

// 二进制 round-trip
test("encodeBinary: 全字节值（0-255）round-trip", () => {
	const bytes = new Uint8Array(256);
	for (let i = 0; i < 256; i++) bytes[i] = i;
	const b64 = encodeBinary(bytes);
	const restored = new Uint8Array(Buffer.from(b64, "base64"));
	assert.deepEqual(restored, bytes);
});

test("encodeBinary: 跨分块边界的随机二进制 round-trip", () => {
	const size = BASE64_CHUNK_SIZE * 2 + 123;
	const bytes = new Uint8Array(size);
	for (let i = 0; i < size; i++) bytes[i] = (i * 31 + 7) & 0xff;
	const restored = new Uint8Array(Buffer.from(encodeBinary(bytes), "base64"));
	assert.deepEqual(restored, bytes);
});

test("encodeBinary: 接受 ArrayBuffer 与 Uint8Array 且结果一致", () => {
	const bytes = new Uint8Array([1, 2, 3, 250, 251]);
	const ab = bytes.slice().buffer;
	assert.equal(encodeBinary(bytes), encodeBinary(ab));
});

// tryDecodeText 容错
test("tryDecodeText: 合法 base64 返回 ok:true", () => {
	const r = tryDecodeText(encodeText("银杏 🌿"));
	assert.equal(r.ok, true);
	assert.equal(r.text, "银杏 🌿");
});

test("tryDecodeText: 非法 base64 返回 ok:false 且不抛错", () => {
	assert.deepEqual(tryDecodeText("!!!not-base64!!!"), { text: "", ok: false });
});
