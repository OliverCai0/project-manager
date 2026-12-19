import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";

/**
 * Renders untrusted markdown (issue descriptions, agent comments) safely:
 * - raw HTML in the source is dropped (`skipHtml`), never injected
 * - dangerous URL schemes (javascript:, data:, vbscript:) are stripped by `defaultUrlTransform`
 * - images are not rendered (avoid tracking pixels / large remote loads); shown as links instead
 * - external links open in a new tab with rel="noopener noreferrer nofollow"
 */
export function Markdown({ children }: { children: string | null | undefined }) {
  if (!children?.trim()) return null;
  return (
    <div className="md" data-testid="markdown-content">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        urlTransform={defaultUrlTransform}
        components={{
          a: ({ href, children: c }) => (
            <a href={href} target="_blank" rel="noopener noreferrer nofollow">
              {c}
            </a>
          ),
          img: ({ src, alt }) =>
            typeof src === "string" && src ? (
              <a href={src} target="_blank" rel="noopener noreferrer nofollow">
                {alt || src}
              </a>
            ) : null,
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
