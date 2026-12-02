export interface Knowledge {
  id: string;
  title: string;
  statement: string;
  evidence: string[];
  createdAt: string;
  updatedAt: string;
  /**
   * `"doc"` 表示这条来自 Agent 自己写的一篇 markdown（`knowledge/**` 下的散文），不是平台写入的
   * 结构化条目——`title` / `statement` 是从文档投影出来的，`evidence` 为空也不代表"没有证据"。
   */
  kind?: "doc";
  /** true = 来自平台共享池（本地没有这一条）；概览页默认不显示共享资源，靠它过滤。 */
  inherited?: boolean;
}

export interface CreateKnowledgeInput {
  title: string;
  statement: string;
  evidence: string[];
}
