export type WikiFrontmatter = Record<string, string | string[]>;

export type WikiLinkRef = {
  isImage: boolean;
  label: string;
  href: string;
};

export type LintWikiResult = {
  ok: boolean;
  pageCount: number;
  wikiFileCount: number;
  skillFileCount: number;
  errors: string[];
};

export function parseYamlFrontmatter(markdown: string): WikiFrontmatter | null;
export function extractMarkdownLinks(markdown: string): WikiLinkRef[];
export function lintWiki(options?: {
  repoRoot?: string;
  wikiDir?: string;
  skillsDir?: string;
  agentsPath?: string;
}): LintWikiResult;
