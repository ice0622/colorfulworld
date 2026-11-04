// 本文 HTML をトップレベルのブロックに分ける純関数（server / client 共用）。
// DOMParser を使うと useEffect 内でしか分割できず、SSR の HTML に本文が出ない
// （検索エンジンにはタイトルだけのページに見える）。DOM API に依存しないパーサで
// 同期的に分割し、SSR とハイドレーションで同じ結果を出す。
import { DomUtils, parseDocument } from "htmlparser2";
import { isTag as isElement, isText, type ChildNode, type Element } from "domhandler";

export type ContentBlock =
  | { kind: "image"; src: string; alt: string; caption?: string }
  | { kind: "html"; html: string }
  | { kind: "text"; text: string };

// 型ガードにしない（false 側で Element 全体が除外され、続く判定が never になるため）
const isTag = (node: ChildNode, name: string) =>
  isElement(node) && node.name === name;

// 画像とキャプションを解決する。
// キャプションの出所は 2 系統：
//   1) CMS（Crepe 画像ブロック）→ markdown の title 属性に入る（例: ![1.33](url "説明")）
//   2) 手書き markdown → 画像直後の同段落テキスト（![alt](url) のすぐ次の行）
// Crepe は alt にアスペクト比の数値を入れるため、数値 alt は意味を持たないものとして扱う。
function resolveImg(img: Element, trailing?: string): ContentBlock {
  const rawAlt = img.attribs.alt?.trim() ?? "";
  const title = img.attribs.title?.trim();
  const caption = trailing?.trim() || title || undefined;

  const altIsRatio = rawAlt !== "" && Number.isFinite(Number(rawAlt));
  const alt = altIsRatio ? (caption ?? "") : rawAlt;

  return { kind: "image", src: img.attribs.src ?? "", alt, caption };
}

function extractImg(node: ChildNode): ContentBlock | null {
  if (!isElement(node)) return null;
  if (node.name === "img") return resolveImg(node);

  if (node.name === "p") {
    const [first, ...rest] = node.children.filter(
      (n) => !(isText(n) && !n.data.trim())
    );

    if (first && isElement(first) && first.name === "img") {
      const trailing = rest
        .map((n) => DomUtils.textContent(n))
        .join("")
        .trim();

      return resolveImg(first, trailing);
    }
  }

  return null;
}

// 空白だけのテキストノードも落とさない（ブロック間の余白を以前の表示と揃えるため）。
export function toContentBlocks(html: string): ContentBlock[] {
  return parseDocument(html).children.map((node) => {
    const img = extractImg(node);
    if (img) return img;
    if (isElement(node)) {
      // 日本語を数値参照にしない（既定だと &#x...; になり HTML が膨らむ）
      return { kind: "html", html: DomUtils.getOuterHTML(node, { encodeEntities: "utf8" }) };
    }
    return { kind: "text", text: DomUtils.textContent(node) };
  });
}

// meta description 未入力時の代替。画像段落を除いたトップレベル <p> の本文冒頭を使う
// （見出し・コード・リストは要約として不自然なので含めない）。
export function excerptFromHtml(html: string, max = 120): string {
  const text = parseDocument(html)
    .children.filter((node) => isTag(node, "p") && !extractImg(node))
    .map((node) => DomUtils.textContent(node))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

  return text.length > max ? `${text.slice(0, max)}…` : text;
}
