import { parseDocument } from "yaml";

/** 只有这两种后缀按 YAML 验；图片、安装包等二进制产出不进来。 */
export function isYamlArtifact(name: string): boolean {
  return /\.ya?ml$/i.test(name);
}

/** 超过这个尺寸不解析：大文件不该因为「格式」把一步判死，也不该为了校验把它整份读进内存。 */
export const YAML_ARTIFACT_MAX_BYTES = 2 * 1024 * 1024;

/**
 * 这份产出是不是平台自己能读回来的 YAML。
 *
 * 模型写的是给人看的报告，而这份文件是给平台读的记录：评审、下一步、用户下载都从它解析。
 * 写坏了等于交了一份没人能读的材料，可原来的完成信号只查「有非空白字节」，看不出来。
 * 返回 `第 N 行第 M 列：<原因>（改法）`；合法返回 undefined。
 */
export function yamlProblem(text: string): string | undefined {
  const first = parseDocument(text).errors[0];
  if (!first) return undefined;
  const pos = first.linePos?.[0];
  const where = pos ? `第 ${pos.line} 行第 ${pos.col} 列：` : "";
  const reason = first.message.split("\n")[0]!.replace(/\s*at line \d+, column \d+:?/, "").trim();
  return `${where}${reason}（值里含 : 或 #、或以 \` 等保留字符开头时要加引号；同名键不要写两遍）`;
}
