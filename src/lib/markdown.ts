import { marked } from "marked";
import DOMPurify from "dompurify";

marked.setOptions({ breaks: true, async: false, gfm: true });

export function renderMarkdown(text: string): string {
  if (!text) return "";
  const html = marked.parse(text) as string;
  return DOMPurify.sanitize(html, {
    ADD_ATTR: ["target"],
    FORBID_TAGS: ["style", "form", "input", "iframe"],
  });
}
