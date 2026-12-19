"use client";

import { createContext, useContext } from "react";

// Labels inside a lesson's blocks follow the course's language, as the
// writing around them does, whatever language the rest of the app is in.

const en = {
  unknownType: "This kind of content ({type}) cannot be shown here yet. Update to the latest version to see it.",
  transferPath: "Transfer path",
  transferFrom: "From",
  transferTo: "Applied to",
  example: "Example",
  imageFailed: "The image could not be generated",
  answerPlaceholder: "Write your answer here…",
  sampleAnswer: "Sample answer",
  shortAnswer: "Short answer",
  fillBlank: "Fill in the blank",
  problem: "Problem",
  hint: "Hint: {hint}",
  revealAnswer: "Show the sample answer",
  code: {
    run: "▶ Run",
    loadingRuntime: "Loading the runtime…",
    running: "Running…",
    save: "Save *",
    saving: "Saving…",
    saved: "Saved",
    restore: "Restore original code",
    restoreTitle: "Restore the code the AI first wrote",
    loadLatest: "Load the latest version",
    loadingLatest: "Loading the latest version…",
    output: "Output",
    timedOut: "Timed out",
    failed: "Error",
    imageAlt: "Image produced by the code",
    noOutput: "(no output)",
    conflict: "This code was changed somewhere else (for example, the AI assistant rewrote it), so this save did not go through. Your changes are still here: copy them first, then choose “Load the latest version” to see the new code.",
    unknown: "No answer came back from the save (the connection dropped). Save again to retry.",
    saveFailed: "Save failed ({status})",
    refreshFailed: "The latest version could not be loaded. Your changes are still here; check the connection and try again.",
  },
  recovery: {
    changed: "A code block you edited was changed into something else or removed (for example, the AI assistant rewrote the course), and your changes were not saved. Copy them before you discard them.",
    removed: "This course was removed, and code you edited in it was not saved. Copy it before you discard it.",
    copy: "Copy code",
    copied: "Copied",
    discard: "Discard",
  },
};

export type BlockCopy = typeof en;

const zh: BlockCopy = {
  unknownType: "此内容类型({type})暂不支持显示，请更新到最新版本后再查看。",
  transferPath: "迁移路径",
  transferFrom: "来源",
  transferTo: "迁移到",
  example: "示例",
  imageFailed: "图片生成失败",
  answerPlaceholder: "在这里写下你的答案…",
  sampleAnswer: "参考答案",
  shortAnswer: "简答",
  fillBlank: "填空",
  problem: "解题",
  hint: "提示：{hint}",
  revealAnswer: "查看参考答案",
  code: {
    run: "▶ 运行",
    loadingRuntime: "正在加载运行环境…",
    running: "运行中…",
    save: "保存 *",
    saving: "保存中…",
    saved: "已保存",
    restore: "恢复初始代码",
    restoreTitle: "恢复 AI 生成的初始代码",
    loadLatest: "载入最新版本",
    loadingLatest: "正在载入最新版本…",
    output: "输出",
    timedOut: "已超时",
    failed: "出错",
    imageAlt: "运行生成的图像",
    noOutput: "（无输出）",
    conflict: "这段代码在别处被改过（例如 AI 助手改写了它），这次保存没有生效。你的修改还在：可以先复制，再点“载入最新版本”看新的内容。",
    unknown: "没有收到保存结果（网络中断），再点一次保存会重试。",
    saveFailed: "保存失败（{status}）",
    refreshFailed: "没能载入最新版本，你的修改还在。请检查网络后重试。",
  },
  recovery: {
    changed: "你修改过的一个代码块已被改成别的内容或删除（例如 AI 助手改写了课程），修改没有保存。可以先复制，再丢弃。",
    removed: "这门课程已被删除，你在里面修改的代码没有保存。可以先复制，再丢弃。",
    copy: "复制代码",
    copied: "已复制",
    discard: "丢弃",
  },
};

export function blockCopyFor(language?: string | null): BlockCopy {
  return language?.toLowerCase().startsWith("zh") ? zh : en;
}

/** The course's language, for the blocks of its lessons. */
export const ContentLanguageContext = createContext<string | null>(null);

export function useBlockCopy(): BlockCopy {
  return blockCopyFor(useContext(ContentLanguageContext));
}

export function fill(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (name in values ? String(values[name]) : match));
}
