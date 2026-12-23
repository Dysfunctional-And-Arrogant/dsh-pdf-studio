import React, { useEffect, useMemo, useRef, useState } from 'react';
import { makeId } from './geometry.js';
import { readPdfFormState } from './pdf-export.js';

const TYPE_LABELS = {
  text: '文本', checkbox: '复选框', dropdown: '下拉框', radio: '单选', optionlist: '多选列表',
};

function pageNumberFor(pageId, pages) {
  const index = pages.findIndex((page) => page.id === pageId);
  return index < 0 ? '?' : String(index + 1);
}

export default function DocumentTools({
  doc, edit, currentPageId, selectedId, busy,
  onClose, onGoPage, onCommit, onMerge, onSplit, onSetReview,
  onAddSignature, onSignCertificate, onRedactSelected, onExportSanitized, onProtect, onCreate,
}) {
  const [tab, setTab] = useState('bookmarks');
  const [bookmarkTitle, setBookmarkTitle] = useState('');
  const [mergeFiles, setMergeFiles] = useState(null);
  const [splitSpec, setSplitSpec] = useState(() => {
    const count = edit.pages.length;
    if (count <= 1) return '1';
    const cut = Math.ceil(count / 2);
    return `1-${cut};${cut + 1}-${count}`;
  });
  const [touchedSplit, setTouchedSplit] = useState(false);
  const [fields, setFields] = useState([]);
  const [fieldsLoading, setFieldsLoading] = useState(false);
  const [fieldsError, setFieldsError] = useState('');
  const [formValues, setFormValues] = useState(() => edit.formValues || {});
  const [signatureText, setSignatureText] = useState('');
  const [signaturePlace, setSignaturePlace] = useState('current');
  const [certificateFile, setCertificateFile] = useState(null);
  const [certificatePassphrase, setCertificatePassphrase] = useState('');
  const [certificateReason, setCertificateReason] = useState('');
  const [certificateError, setCertificateError] = useState('');
  const certificateRef = useRef(null);
  const [protectPassword, setProtectPassword] = useState('');
  const [protectConfirm, setProtectConfirm] = useState('');
  const [protectOwner, setProtectOwner] = useState('');
  const [protectError, setProtectError] = useState('');
  const [protectAllowed, setProtectAllowed] = useState({
    print: true, copy: false, modify: false, annotate: false, forms: false, assemble: false,
  });
  const [createKind, setCreateKind] = useState('blank');
  const [createText, setCreateText] = useState('');
  const createFileRef = useRef(null);
  const mergeRef = useRef(null);
  const pages = edit.pages;
  const bookmarks = Array.isArray(edit.bookmarks) ? edit.bookmarks : [];
  const annotations = edit.annotations || [];
  const selected = annotations.find((ann) => ann.id === selectedId) || null;
  const currentIndex = Math.max(0, pages.findIndex((page) => page.id === currentPageId));

  useEffect(() => {
    if (touchedSplit) return;
    const count = pages.length;
    if (count <= 1) setSplitSpec('1');
    else {
      const cut = Math.ceil(count / 2);
      setSplitSpec(`1-${cut};${cut + 1}-${count}`);
    }
  }, [pages.length, touchedSplit]);

  useEffect(() => {
    let dead = false;
    setFieldsLoading(true);
    setFieldsError('');
    readPdfFormState(doc.bytes)
      .then((list) => { if (!dead) setFields(list); })
      .catch((error) => { if (!dead) { setFields([]); setFieldsError(error?.message || '读取表单失败'); } })
      .finally(() => { if (!dead) setFieldsLoading(false); });
    return () => { dead = true; };
  }, [doc.bytes]);

  const commented = useMemo(() => annotations.filter((ann) => ann.comment || ann.reviewStatus), [annotations]);
  const approvedCount = annotations.filter((ann) => ann.reviewStatus === 'approved').length;

  function addBookmark() {
    const title = bookmarkTitle.trim() || `第 ${currentIndex + 1} 页`;
    const target = currentPageId || pages[0]?.id;
    if (!target) return;
    onCommit((state) => ({
      ...state,
      bookmarks: [...(Array.isArray(state.bookmarks) ? state.bookmarks : []), {
        id: makeId('bookmark'), title, pageId: target,
      }],
    }));
    setBookmarkTitle('');
  }

  function updateBookmark(id, patch) {
    onCommit((state) => ({
      ...state,
      bookmarks: (state.bookmarks || []).map((item) => (item.id === id ? { ...item, ...patch } : item)),
    }), { coalesceKey: `bookmark:${id}:${Object.keys(patch).join(',')}` });
  }

  function removeBookmark(id) {
    onCommit((state) => ({
      ...state,
      bookmarks: (state.bookmarks || []).filter((item) => item.id !== id),
    }));
  }

  function updateFormValue(field, value) {
    setFormValues((previous) => ({ ...previous, [field.name]: value }));
  }

  function saveFormValues() {
    const picked = {};
    for (const field of fields) {
      const value = formValues[field.name];
      if (value !== undefined) picked[field.name] = value;
    }
    onCommit((state) => ({ ...state, formValues: { ...(state.formValues || {}), ...picked } }));
    setFormValues((previous) => ({ ...previous, ...picked }));
  }

  function clearFormValues() {
    const cleared = {};
    for (const field of fields) {
      cleared[field.name] = field.type === 'checkbox' ? false : (field.type === 'dropdown' || field.type === 'optionlist' ? [] : '');
    }
    setFormValues(cleared);
  }

  function createFromForm() {
    const files = createKind !== 'blank' && createKind !== 'txt' && createKind !== 'md'
      ? Array.from(createFileRef.current?.files || [])
      : [];
    onCreate({ kind: createKind, files, text: createText });
  }

  function toggleProtectAllowed(key) {
    setProtectAllowed((previous) => ({ ...previous, [key]: !previous[key] }));
    setProtectError('');
  }

  function protectFromForm() {
    if (protectPassword.length < 4) {
      setProtectError('打开密码至少需要 4 个字符。');
      return;
    }
    if (protectPassword !== protectConfirm) {
      setProtectError('两次输入的打开密码不一致。');
      return;
    }
    if (protectOwner.trim() && protectOwner.trim().length < 4) {
      setProtectError('所有者密码至少需要 4 个字符，或留空沿用打开密码。');
      return;
    }
    setProtectError('');
    onProtect({
      userPassword: protectPassword,
      ownerPassword: protectOwner.trim(),
      allowed: protectAllowed,
    });
  }

  function signWithCertificate() {
    if (!certificateFile) {
      setCertificateError('请先选择 .p12 或 .pfx 数字证书文件。');
      return;
    }
    if (!/\.(p12|pfx)$/i.test(certificateFile.name)) {
      setCertificateError('请选择 .p12 或 .pfx 格式的 PKCS#12 数字证书文件。');
      return;
    }
    setCertificateError('');
    const passphrase = certificatePassphrase;
    setCertificatePassphrase('');
    onSignCertificate({
      certificateFile,
      passphrase,
      reason: certificateReason.trim(),
      pageIndex: currentIndex,
    });
  }

  return (
    <div className="pdfs-dt-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="pdfs-dt-modal" role="dialog" aria-modal="true" aria-label="文档工具">
        <header className="pdfs-dt-head">
          <div><strong>文档工具</strong><span>{doc.name}</span></div>
          <button type="button" className="pdfs-icon-btn" onClick={onClose} aria-label="关闭文档工具">×</button>
        </header>
        <div className="pdfs-dt-tabs" role="tablist" aria-label="文档工具分类">
          {[
            ['bookmarks', '书签'], ['organize', '页面组织'], ['review', '评论与批准'],
            ['forms', '表单与签名'], ['protect', '保护与脱敏'], ['create', '新建 PDF'],
          ].map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={tab === id}
              className={tab === id ? 'is-active' : ''} onClick={() => setTab(id)}>{label}</button>
          ))}
        </div>

        <div className="pdfs-dt-body">
          {tab === 'bookmarks' ? (
            <div className="pdfs-dt-pane">
              <p className="pdfs-dt-help">书签会保存为 PDF 的大纲，可从这里或左侧页面栏快速跳到你关心的章节。</p>
              <div className="pdfs-dt-row">
                <input className="pdfs-input" value={bookmarkTitle} onChange={(event) => setBookmarkTitle(event.target.value)} placeholder={`书签标题（默认：第 ${currentIndex + 1} 页）`} aria-label="新书签标题" />
                <button type="button" className="pdfs-btn pdfs-btn-primary" onClick={addBookmark}>添加当前页书签</button>
              </div>
              {!bookmarks.length ? <p className="pdfs-dt-empty">还没有书签。读到这里时加一个，回来可以直接跳到那一页。</p> : (
                <ul className="pdfs-dt-list">
                  {bookmarks.map((item, index) => (
                    <li key={item.id} className="pdfs-dt-item">
                      <span className="pdfs-dt-ord">{index + 1}</span>
                      <input className="pdfs-input" value={item.title} aria-label={`书签 ${index + 1} 标题`}
                        onChange={(event) => updateBookmark(item.id, { title: event.target.value })} />
                      <button type="button" className="pdfs-btn pdfs-btn-ghost" onClick={() => onGoPage(item.pageId)}>第 {pageNumberFor(item.pageId, pages)} 页</button>
                      <button type="button" className="pdfs-btn pdfs-btn-ghost" onClick={() => removeBookmark(item.id)}>删除</button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : null}

          {tab === 'organize' ? (
            <div className="pdfs-dt-pane">
              <h4>合并其它 PDF</h4>
              <p className="pdfs-dt-help">按选择顺序把其它 PDF 接在当前编辑结果后面，合并结果会作为新文件下载。当前文档的旋转、批注、表单值、书签会保留；其他文件的交互表单与书签不会合并。</p>
              <input ref={mergeRef} type="file" accept="application/pdf,.pdf" multiple aria-label="选择要合并的 PDF" onChange={(event) => setMergeFiles(Array.from(event.target.files || []))} />
              <button type="button" className="pdfs-btn" disabled={busy || !mergeFiles?.length} onClick={() => onMerge(mergeFiles)}>合并选中的 {mergeFiles?.length || 0} 个 PDF</button>
              <hr />
              <h4>拆分当前文档</h4>
              <p className="pdfs-dt-help">分号或换行分隔每个输出；逗号分隔同一份中的页面，例如 <code>1-3; 4,6-8</code>。拆分前会先应用当前的页面顺序与批注。</p>
              <textarea className="pdfs-dt-textarea" value={splitSpec} aria-label="拆分页码范围"
                onChange={(event) => { setSplitSpec(event.target.value); setTouchedSplit(true); }} rows={3} />
              <button type="button" className="pdfs-btn" disabled={busy} onClick={() => onSplit(splitSpec)}>按页码拆分并下载</button>
            </div>
          ) : null}

          {tab === 'review' ? (
            <div className="pdfs-dt-pane">
              <p className="pdfs-dt-help">对带评论的批注逐条标记批准、驳回或已解决。状态会随当前编辑保留，并写入导出的 PDF 批注状态。已统计批准 {approvedCount} 条。</p>
              <div className="pdfs-dt-row">
                <button type="button" className="pdfs-btn" onClick={() => onSetReview(null, 'approved')}>全部批准</button>
                <button type="button" className="pdfs-btn pdfs-btn-ghost" onClick={() => onSetReview(null, '')}>清除全部审批</button>
              </div>
              {!commented.length ? <p className="pdfs-dt-empty">还没有带评论的批注。先框选原文并添加文字标记（高亮、下划线、波浪线或删除线），写下评论后再来审批。</p> : (
                <ul className="pdfs-dt-list">
                  {commented.map((ann) => (
                    <li key={ann.id} className="pdfs-dt-item pdfs-dt-comment">
                      <div>
                        <strong>第 {pageNumberFor(ann.page, pages)} 页</strong>
                        <span>{ann.type === 'markup' ? '文字标记' : ann.type === 'text' ? '文本框' : '图形批注'}</span>
                        <p>{ann.comment || '（无文字评论）'}</p>
                      </div>
                      <select aria-label={`审批状态：${ann.comment || ann.id}`} value={ann.reviewStatus || ''}
                        onChange={(event) => onSetReview(ann.id, event.target.value)}>
                        <option value="">待处理</option>
                        <option value="approved">批准</option>
                        <option value="rejected">驳回</option>
                        <option value="resolved">已解决</option>
                      </select>
                      <button type="button" className="pdfs-btn pdfs-btn-ghost" onClick={() => onGoPage(ann.page)}>定位</button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : null}

          {tab === 'forms' ? (
            <div className="pdfs-dt-pane">
              <h4>可填写表单</h4>
              {fieldsLoading ? <p className="pdfs-dt-empty">正在读取 PDF 表单字段…</p> : null}
              {fieldsError ? <p className="pdfs-dt-error">{fieldsError}</p> : null}
              {!fieldsLoading && !fieldsError && !fields.length ? <p className="pdfs-dt-empty">这个 PDF 没有可填写的 AcroForm 文本、勾选项或选择项。平面 PDF 不会自动变成可填表单。</p> : null}
              {fields.length ? (
                <>
                  <div className="pdfs-dt-form">
                    {fields.map((field) => {
                      const value = formValues[field.name] ?? (field.type === 'checkbox' ? false : (field.type === 'radio' ? '' : (Array.isArray(field.value) ? field.value : '')));
                      if (field.type === 'checkbox') return (
                        <label key={field.name} className="pdfs-dt-field pdfs-dt-check">
                          <input type="checkbox" checked={Boolean(value)} disabled={field.readOnly}
                            onChange={(event) => updateFormValue(field, event.target.checked)} />{field.name}
                        </label>
                      );
                      if (field.type === 'dropdown' || field.type === 'radio' || field.type === 'optionlist') {
                        const multiple = field.type === 'optionlist';
                        const selectedValue = multiple ? (Array.isArray(value) ? value : []) : String(value ?? '');
                        return (
                          <label key={field.name} className="pdfs-dt-field">
                            <span>{field.name} <em>{TYPE_LABELS[field.type]}</em></span>
                            <select multiple={multiple} value={selectedValue} disabled={field.readOnly}
                              onChange={(event) => updateFormValue(field, multiple ? Array.from(event.target.selectedOptions, (o) => o.value) : event.target.value)}>
                              {!multiple ? <option value="">（未选择）</option> : null}
                              {field.options.map((option) => <option key={option} value={option}>{option}</option>)}
                            </select>
                          </label>
                        );
                      }
                      return (
                        <label key={field.name} className="pdfs-dt-field">
                          <span>{field.name}</span>
                          {field.multiline
                            ? <textarea rows={2} value={String(value ?? '')} disabled={field.readOnly} onChange={(event) => updateFormValue(field, event.target.value)} />
                            : <input value={String(value ?? '')} disabled={field.readOnly} onChange={(event) => updateFormValue(field, event.target.value)} />}
                        </label>
                      );
                    })}
                  </div>
                  <div className="pdfs-dt-row">
                    <button type="button" className="pdfs-btn pdfs-btn-primary" onClick={saveFormValues}>写入表单（保存后生效）</button>
                    <button type="button" className="pdfs-btn pdfs-btn-ghost" onClick={clearFormValues}>清空填写</button>
                  </div>
                </>
              ) : null}
              <hr />
              <h4>在页面上签名</h4>
              <p className="pdfs-dt-help">写入可编辑的签名文字，位置在当前页左下；签名只是页面上的文字，不是数字证书，也不会自动认证身份。可以像文本一样移动、修改或删除。</p>
              <div className="pdfs-dt-row">
                <input className="pdfs-input" placeholder="输入签名文字，例如：王某某" value={signatureText} onChange={(event) => setSignatureText(event.target.value)} aria-label="签名文字" />
                <select aria-label="签名位置" value={signaturePlace} onChange={(event) => setSignaturePlace(event.target.value)}><option value="current">当前页左下</option></select>
                <button type="button" className="pdfs-btn" onClick={() => { onAddSignature(signatureText, signaturePlace); setSignatureText(''); }}>添加签名</button>
              </div>
              <hr />
              <h4>数字证书签名（PKCS#7 / X.509）</h4>
              <p className="pdfs-dt-help">用本地 .p12 或 .pfx 证书给当前编辑结果添加真实的数字签名，签名区位于当前页右下角。证书和密码只在本机 DSH 后端处理，不会上传到云端；原文件不会被改写。阅读器是否显示“签名有效”取决于它是否信任你的证书（自签名证书通常显示“签名有效性未知”）。</p>
              <label className="pdfs-dt-field"><span>证书文件（.p12 / .pfx）</span>
                <input ref={certificateRef} type="file" accept=".p12,.pfx,application/x-pkcs12,application/pkcs12" aria-label="PDF 数字证书文件"
                  onChange={(event) => { setCertificateFile(event.target.files?.[0] || null); setCertificateError(''); }} />
              </label>
              {certificateFile ? <p className="pdfs-dt-help">已选择：{certificateFile.name}</p> : null}
              <label className="pdfs-dt-field"><span>证书密码</span>
                <input type="password" autoComplete="new-password" value={certificatePassphrase}
                  onChange={(event) => { setCertificatePassphrase(event.target.value); setCertificateError(''); }}
                  aria-label="PDF 数字证书密码" />
              </label>
              <label className="pdfs-dt-field"><span>签名原因（可选）</span>
                <input className="pdfs-input" value={certificateReason} maxLength={500}
                  onChange={(event) => setCertificateReason(event.target.value)}
                  placeholder="例如：已核对最终版本" aria-label="证书签名原因" />
              </label>
              {certificateError ? <p className="pdfs-dt-error" role="alert">{certificateError}</p> : null}
              <button type="button" className="pdfs-btn pdfs-btn-primary" disabled={busy} onClick={signWithCertificate}>添加证书签名并下载副本</button>
            </div>
          ) : null}

          {tab === 'protect' ? (
            <div className="pdfs-dt-pane">
              <h4>脱敏遮盖</h4>
              <p className="pdfs-dt-help">先用矩形或椭圆工具框选敏感内容，再选中它并点“标记为脱敏”。脱敏形状始终不透明黑色，不带边框。</p>
              {selected ? <p className="pdfs-dt-help">当前选中：{selected.type === 'rect' ? '矩形' : selected.type === 'ellipse' ? '椭圆' : '其它批注'}，{selected.redact ? '已标记为脱敏' : '尚未标记为脱敏'}。</p> : <p className="pdfs-dt-empty">当前没有选中的矩形或椭圆。</p>}
              <div className="pdfs-dt-row">
                <button type="button" className="pdfs-btn" disabled={!selected || (selected.type !== 'rect' && selected.type !== 'ellipse')} onClick={() => onRedactSelected(true)}>标记为脱敏</button>
                <button type="button" className="pdfs-btn pdfs-btn-ghost" disabled={!selected?.redact} onClick={() => onRedactSelected(false)}>取消脱敏</button>
              </div>
              <hr />
              <h4>生成不可还原的脱敏副本</h4>
              <p className="pdfs-dt-help">导出前会把含脱敏标记的页面转成不透明图片再写回 PDF，从而移除这些页底下原有的文字、图片和批注层。页面方向、其它附件和链接可能变成平面图像；原文件不会被改写。</p>
              <button type="button" className="pdfs-btn pdfs-btn-primary" disabled={busy || !annotations.some((ann) => ann.redact && ann.page === currentPageId)} onClick={onExportSanitized}>下载脱敏副本</button>
              <hr />
              <h4>文件密码</h4>
              <p className="pdfs-dt-help">给当前编辑内容生成一个新的加密副本（AES-256）。打开密码用来打开文件；所有者密码用于权限控制，留空时沿用打开密码。权限由 PDF 阅读器遵守，不是防截屏或防转存的 DRM。</p>
              <label className="pdfs-dt-field"><span>打开密码</span>
                <input type="password" autoComplete="new-password" value={protectPassword} onChange={(event) => setProtectPassword(event.target.value)} aria-label="PDF 打开密码" />
              </label>
              <label className="pdfs-dt-field"><span>再输一次打开密码</span>
                <input type="password" autoComplete="new-password" value={protectConfirm} onChange={(event) => setProtectConfirm(event.target.value)} aria-label="确认 PDF 打开密码" />
              </label>
              <label className="pdfs-dt-field"><span>所有者密码（可选）</span>
                <input type="password" autoComplete="new-password" value={protectOwner} onChange={(event) => setProtectOwner(event.target.value)} aria-label="PDF 所有者密码" />
              </label>
              <fieldset className="pdfs-dt-permissions">
                <legend>允许的操作</legend>
                <label><input type="checkbox" checked={protectAllowed.print} onChange={() => toggleProtectAllowed('print')} />打印</label>
                <label><input type="checkbox" checked={protectAllowed.copy} onChange={() => toggleProtectAllowed('copy')} />复制文字和图像</label>
                <label><input type="checkbox" checked={protectAllowed.modify} onChange={() => toggleProtectAllowed('modify')} />修改内容</label>
                <label><input type="checkbox" checked={protectAllowed.annotate} onChange={() => toggleProtectAllowed('annotate')} />添加或修改批注</label>
                <label><input type="checkbox" checked={protectAllowed.forms} onChange={() => toggleProtectAllowed('forms')} />填写表单</label>
                <label><input type="checkbox" checked={protectAllowed.assemble} onChange={() => toggleProtectAllowed('assemble')} />组装页面</label>
              </fieldset>
              {protectError ? <p className="pdfs-dt-error" role="alert">{protectError}</p> : null}
              <button type="button" className="pdfs-btn pdfs-btn-primary" disabled={busy} onClick={protectFromForm}>下载受密码保护的副本</button>
            </div>
          ) : null}

          {tab === 'create' ? (
            <div className="pdfs-dt-pane">
              <h4>从其它内容创建 PDF</h4>
              <p className="pdfs-dt-help">创建一个新的未命名 PDF，并作为单独标签打开。文本排版使用当前的中文字体，文字可选择。创建的 PDF 会像其它本地 PDF 一样，可保存或下载。</p>
              <label className="pdfs-dt-field">
                <span>来源</span>
                <select value={createKind} onChange={(event) => setCreateKind(event.target.value)} aria-label="创建 PDF 的来源">
                  <option value="blank">空白页</option>
                  <option value="images">图片（PNG / JPEG，每张一页）</option>
                  <option value="txt">TXT 文本</option>
                  <option value="md">Markdown</option>
                  <option value="docx">Word（.docx，Microsoft Office 原版式）</option>
                  <option value="doc">Word（旧版 .doc，Microsoft Office 原版式）</option>
                  <option value="pptx">PowerPoint（.pptx，Microsoft Office 原版式）</option>
                  <option value="ppt">PowerPoint（旧版 .ppt，Microsoft Office 原版式）</option>
                </select>
              </label>
              {createKind === 'txt' || createKind === 'md' ? (
                <textarea className="pdfs-dt-textarea" rows={7} value={createText} onChange={(event) => setCreateText(event.target.value)}
                  placeholder={createKind === 'md' ? '# 标题\n\n输入 Markdown，会转换为可选择的排版文本' : '输入文本，每个换行都会保留'} aria-label="PDF 正文" />
              ) : null}
              {['images', 'docx', 'doc', 'pptx', 'ppt'].includes(createKind) ? (
                <input ref={createFileRef} type="file" aria-label="选择要创建的源文件"
                  accept={createKind === 'images' ? 'image/png,image/jpeg,.png,.jpg,.jpeg'
                    : createKind === 'docx' ? '.docx' : createKind === 'doc' ? '.doc'
                      : createKind === 'pptx' ? '.pptx' : '.ppt'} multiple={createKind === 'images'} />
              ) : null}
              <button type="button" className="pdfs-btn pdfs-btn-primary" disabled={busy} onClick={createFromForm}>创建并打开 PDF</button>
              <p className="pdfs-dt-help">在装有 Microsoft Office 的 Windows 上，Word/PowerPoint（含旧版 .doc/.ppt）会优先用本机 Office 导出，保留原版式、图片、表格和图表（转换在本机完成，不上传）。Office 不可用或转换失败时，.docx/.pptx 才回退到纯文字重建，并会明确提示。图片创建按原始比例缩放，不识别图片文字。</p>
            </div>
          ) : null}
        </div>
      </section>
    </div>
  );
}
