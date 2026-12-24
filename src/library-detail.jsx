import React from 'react';
import Icon from './icons.jsx';
import { parseSummaryMarkup } from './summary-format.js';

function externalLink(raw, fallbackPrefix = '') {
  const value = String(raw || '').trim();
  if (!value) return '';
  if (/^https?:\/\//i.test(value)) return value;
  return fallbackPrefix ? `${fallbackPrefix}${encodeURIComponent(value)}` : value;
}

function issueLine(document) {
  const volumeIssue = `${document.volume || ''}${document.issue ? `(${document.issue})` : ''}`;
  return [volumeIssue, document.pages].filter(Boolean).join('，');
}

function ExternalValue({ raw, href, mono = false }) {
  if (!raw) return <span className="pdfs-kb-detail-empty">—</span>;
  if (!href) return <span className={mono ? 'pdfs-kb-detail-mono' : ''}>{raw}</span>;
  return (
    <a className={mono ? 'pdfs-kb-detail-mono' : ''} href={href} target="_blank" rel="noreferrer">
      {raw}
    </a>
  );
}

/**
 * A read-only view of what the library knows about a paper. The actual PDF is
 * opened only from the action here, after the reader has had a chance to see
 * the fixed summary and the bibliographic record.
 */
export default function DocumentDetailPanel({
  document,
  summaryState,
  lookupState,
  working = false,
  attaching = false,
  onOpen,
  onEdit,
  onAttachPdf,
  onRetrySummary,
  onClose,
}) {
  if (!document) return null;
  const hasPdf = document.hasPdf !== false;
  const isCitation = document.source === 'citation';
  const isMarkdown = document.source === 'markdown';
  const isBibliographic = hasPdf || isCitation;
  const paragraphs = parseSummaryMarkup(summaryState?.text || '');
  const journalIssue = issueLine(document);
  const doiHref = document.doi ? externalLink(document.doi, 'https://doi.org/') : '';
  const pmidHref = document.pmid ? externalLink(document.pmid, 'https://pubmed.ncbi.nlm.nih.gov/') : '';
  const webHref = document.url ? externalLink(document.url) : '';
  const lookupLoading = lookupState?.status === 'loading';
  const summaryStatus = summaryState?.status || 'idle';
  const kindLabel = isCitation ? '文献详情' : isMarkdown ? 'Markdown 笔记' : hasPdf ? '文献详情' : '文件详情';

  return (
    <aside className="pdfs-kb-detail" aria-label="文献详情">
      <div className="pdfs-kb-detail-head">
        <span className="pdfs-kb-detail-kicker">{kindLabel}</span>
        <button type="button" className="pdfs-icon-btn pdfs-kb-detail-close" onClick={onClose} title="关闭详情页" aria-label="关闭详情页">
          {'<<<'}
        </button>
      </div>

      <h2 className="pdfs-kb-detail-title">{document.title || document.originalName || '未命名文献'}</h2>
      {isBibliographic ? <p className="pdfs-kb-detail-authors">{document.authors || '作者尚未提供'}</p> : null}

      {isBibliographic ? <dl className="pdfs-kb-detail-meta">
        <div>
          <dt>期刊</dt>
          <dd>{document.journal || <span className="pdfs-kb-detail-empty">尚未匹配</span>}</dd>
        </div>
        <div>
          <dt>发表时间</dt>
          <dd>{document.publicationDate || <span className="pdfs-kb-detail-empty">尚未匹配</span>}</dd>
        </div>
        <div className="pdfs-kb-detail-doi">
          <dt>DOI</dt>
          <dd><ExternalValue raw={document.doi} href={doiHref} mono /></dd>
        </div>
        <div>
          <dt>PMID</dt>
          <dd><ExternalValue raw={document.pmid} href={pmidHref} mono /></dd>
        </div>
        {journalIssue ? (
          <div>
            <dt>卷期页</dt>
            <dd>{journalIssue}</dd>
          </div>
        ) : null}
        {webHref && !document.doi && !document.pmid ? (
          <div>
            <dt>链接</dt>
            <dd><ExternalValue raw={document.url} href={webHref} /></dd>
          </div>
        ) : null}
      </dl> : (
        <dl className="pdfs-kb-detail-meta">
          <div>
            <dt>类型</dt>
            <dd>{document.mimeType || '知识库文件'}</dd>
          </div>
          <div>
            <dt>大小</dt>
            <dd>{Number(document.sizeBytes || 0).toLocaleString('zh-CN')} 字节</dd>
          </div>
        </dl>
      )}

      {hasPdf ? (
        <button type="button" className="pdfs-btn pdfs-btn-primary pdfs-kb-detail-open" onClick={onOpen} disabled={working}>
          <Icon name="file" size={15} />{working ? '正在打开…' : '打开 PDF'}
        </button>
      ) : (
        <div className="pdfs-kb-detail-no-pdf">
          <Icon name="file" size={17} />
          {isMarkdown ? (
            <div>
              <strong>Markdown 笔记</strong>
              <p>正文保存在知识库目录中的 .md 文件里。</p>
              <button type="button" className="pdfs-btn pdfs-btn-primary pdfs-kb-detail-open" onClick={onOpen} disabled={working}>
                <Icon name="file" size={15} />{working ? '正在打开…' : '打开笔记'}
              </button>
            </div>
          ) : isCitation ? (
            <div>
              <strong>仅引用记录</strong>
              <p>这条文献是从引用文件导入的，知识库尚未附带真正的 PDF 文件。可从本机选择对应的 PDF 补挂到这条记录；原有标签、分组和文献信息都会保留。</p>
              {onAttachPdf ? (
                <button
                  type="button"
                  className="pdfs-btn pdfs-btn-primary pdfs-btn-small pdfs-kb-detail-attach-pdf"
                  onClick={onAttachPdf}
                  disabled={working || attaching}
                >
                  <Icon name="plus" size={14} />{attaching ? '正在添加 PDF…' : '添加 PDF'}
                </button>
              ) : null}
            </div>
          ) : (
            <div>
              <strong>通用文件</strong>
              <p>这个文件已保存在知识库中，当前可直接打开的是 PDF 和 Markdown，其他格式暂只保留原件。</p>
            </div>
          )}
        </div>
      )}

      <div className="pdfs-kb-detail-tags" aria-label="文献标签">
        <span className="pdfs-kb-detail-tags-label">标签</span>
        {document.tags?.length ? document.tags.map((tag) => (
          <span key={tag} className="pdfs-kb-card-tag">{tag}</span>
        )) : <span className="pdfs-kb-detail-tags-empty">暂无标签</span>}
      </div>

      <div className="pdfs-kb-detail-toolbar">
        <button
          type="button"
          className="pdfs-btn pdfs-btn-ghost pdfs-btn-small"
          onClick={onEdit}
          disabled={working}
        >
          编辑信息
        </button>
      </div>
      {lookupState?.message ? (
        <p className={`pdfs-kb-lookup-message is-${lookupState.status || 'idle'}`} role="status">{lookupState.message}</p>
      ) : null}
      {isBibliographic ? (
        <p className="pdfs-kb-detail-lookup-note">
          文献信息自动从 PDF、引用文件或 PubMed 获取，只补缺项，不会覆盖已有信息。
        </p>
      ) : null}

      {document.abstract ? (
        <details className="pdfs-kb-detail-abstract">
          <summary>显示摘要原文</summary>
          <p>{document.abstract}</p>
        </details>
      ) : null}

      {isBibliographic ? <section className="pdfs-kb-detail-summary" aria-label="文章总结">
        <h3>文章总结</h3>
        {summaryStatus === 'queued' ? (
          <p className="pdfs-kb-detail-summary-muted">
            <span className="pdfs-spinner" aria-hidden="true" />
            排队等待生成文章总结，前面完成后会自动开始…
          </p>
        ) : null}
        {summaryStatus === 'loading' || summaryStatus === 'idle' ? (
          <p className="pdfs-kb-detail-summary-muted">
            <span className="pdfs-spinner" aria-hidden="true" />
            {summaryState?.background ? '正在后台生成文章总结…' : '正在读取文章总结…'}
          </p>
        ) : null}
        {summaryStatus === 'error' ? (
          <div className="pdfs-kb-detail-summary-error" role="alert">
            <p>{summaryState.error}</p>
            {onRetrySummary ? (
              <button type="button" className="pdfs-btn pdfs-btn-ghost pdfs-btn-small" onClick={onRetrySummary}>
                重试生成
              </button>
            ) : null}
          </div>
        ) : null}
        {summaryStatus === 'none' ? (
          <p className="pdfs-kb-detail-summary-muted">
            {hasPdf
              ? '导入 PDF 后会在后台自动生成文章总结，请稍后回来查看。'
              : '这条文献只有引用信息。导入含 PDF 的文献后，会自动生成文章总结。'}
          </p>
        ) : null}
        {summaryStatus === 'success' ? (
          <>
            <div className="pdfs-summary-text pdfs-kb-detail-summary-text">
              {paragraphs.map((paragraph, index) => (
                <p key={index}>
                  {paragraph.map((run, runIndex) => (
                    run.kind === 'text'
                      ? run.text
                      : <strong key={runIndex} className={`pdfs-summary-emphasis pdfs-summary-${run.kind}`}>{run.text}</strong>
                  ))}
                </p>
              ))}
            </div>
            <p className="pdfs-kb-detail-summary-foot">
              {summaryState.model ? `文章总结 · ${summaryState.model}` : '已保存在本地知识库中'}
            </p>
          </>
        ) : null}
      </section> : null}
    </aside>
  );
}
