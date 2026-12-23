// Certificate-based PDF signing. Everything here runs in the local Node host:
// the PDF, the PKCS#12 certificate and its passphrase never leave this machine.
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { PDFDocument, PDFName, PDFString, StandardFonts, rgb } from 'pdf-lib';

const require = createRequire(import.meta.url);
const forge = require('node-forge');
const { pdflibAddPlaceholder } = require('@signpdf/placeholder-pdf-lib');
const { P12Signer } = require('@signpdf/signer-p12');
const signpdfModule = require('@signpdf/signpdf');
const signpdf = signpdfModule.default || signpdfModule;

const MAX_PDF_BYTES = 250 * 1024 * 1024;
const MAX_CERT_BYTES = 2 * 1024 * 1024;
const SIGNATURE_PLACEHOLDER = 16384;

export class PdfSigningError extends Error {
  constructor(message, { status = 422, code = 'PDF_SIGNING_FAILED' } = {}) {
    super(message);
    this.name = 'PdfSigningError';
    this.status = status;
    this.code = code;
  }
}

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  return Buffer.alloc(0);
}

function certificateName(certificate) {
  const field = certificate.subject?.getField?.('CN');
  const value = field?.value;
  if (Array.isArray(value) && value.length) return String(value[0]);
  if (value) return String(value);
  return certificate.subject?.attributes?.map((item) => String(item.value || '')).filter(Boolean)[0]
    || '证书签名者';
}

function readableName(attributes) {
  return (attributes || [])
    .map((item) => `${item.shortName || item.type || ''}=${item.value ?? ''}`)
    .filter((item) => !item.startsWith('='))
    .join(', ');
}

function certificateFingerprint(certificate) {
  const der = forge.asn1.toDer(forge.pki.certificateToAsn1(certificate)).getBytes();
  const hash = crypto.createHash('sha256').update(Buffer.from(der, 'binary')).digest('hex').toUpperCase();
  return hash.match(/../g)?.join(':') || hash;
}

/**
 * Read and validate the PKCS#12 bundle. This also decrypts its private key
 * with the supplied passphrase, so a wrong password fails before signing.
 */
function readP12(certificateBytes, passphrase) {
  let p12;
  try {
    const asn1 = forge.asn1.fromDer(forge.util.createBuffer(certificateBytes.toString('binary')));
    p12 = forge.pkcs12.pkcs12FromAsn1(asn1, false, passphrase);
  } catch {
    throw new PdfSigningError('无法打开证书：证书密码不正确，或文件不是有效的 PKCS#12（.p12/.pfx）证书。', {
      code: 'INVALID_CERTIFICATE_PASSWORD',
    });
  }
  const certBags = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] || [];
  let keyBags = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag] || [];
  if (!keyBags.length) {
    keyBags = p12.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag] || [];
  }
  const privateKey = keyBags[0]?.key;
  if (!certBags.length || !privateKey) {
    throw new PdfSigningError('这个证书文件中缺少私钥或证书，不能用于 PDF 签名。', {
      code: 'INCOMPLETE_CERTIFICATE',
    });
  }
  let certificate = null;
  for (const bag of certBags) {
    const candidate = bag.cert;
    if (!candidate?.publicKey || !candidate.publicKey.n || !candidate.publicKey.e) continue;
    try {
      if (privateKey.n.compareTo(candidate.publicKey.n) === 0
        && privateKey.e.compareTo(candidate.publicKey.e) === 0) {
        certificate = candidate;
        break;
      }
    } catch { /* try the next certificate in the bundle */ }
  }
  if (!certificate) {
    throw new PdfSigningError('证书文件的私钥和证书不匹配，不能用于 PDF 签名。', {
      code: 'CERTIFICATE_KEY_MISMATCH',
    });
  }
  const notBefore = certificate.validity?.notBefore || null;
  const notAfter = certificate.validity?.notAfter || null;
  const now = Date.now();
  return {
    p12,
    certificate,
    signerName: certificateName(certificate),
    subject: readableName(certificate.subject?.attributes),
    issuer: readableName(certificate.issuer?.attributes),
    validFrom: notBefore ? new Date(notBefore).toISOString() : null,
    validTo: notAfter ? new Date(notAfter).toISOString() : null,
    expired: Boolean(notAfter && new Date(notAfter).getTime() < now),
    notYetValid: Boolean(notBefore && new Date(notBefore).getTime() > now),
    fingerprint: certificateFingerprint(certificate),
  };
}

/** Keep drawing-time labels in the WinAnsi range supported by the built-in font. */
function asciiLabel(value, fallback = '') {
  const text = String(value || '').replace(/[^\x20-\x7e]/g, '?').replace(/\s+/g, ' ').trim();
  return text || fallback;
}

function dateLabel(date) {
  const d = new Date(date);
  const pad = (value) => String(value).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Add a real detached PKCS#7 / X.509 signature to a PDF. The output is an
 * ordinary signed PDF; the source bytes are never modified.
 */
export async function signPdfWithP12({
  pdfBytes,
  certificateBytes,
  passphrase = '',
  reason = '',
  location = '',
  pageIndex = 0,
  signingTime = new Date(),
  renderAppearance = true,
}) {
  const pdf = toBuffer(pdfBytes);
  const cert = toBuffer(certificateBytes);
  if (!pdf.length) throw new PdfSigningError('没有可签名的 PDF 内容。', { status: 400, code: 'EMPTY_PDF' });
  if (pdf.length > MAX_PDF_BYTES) {
    throw new PdfSigningError('这份 PDF 超过 250 MB，无法在本机完成证书签名。', { status: 413, code: 'PDF_TOO_LARGE' });
  }
  if (!cert.length) throw new PdfSigningError('请先选择 .p12 或 .pfx 数字证书文件。', { status: 400, code: 'MISSING_CERTIFICATE' });
  if (cert.length > MAX_CERT_BYTES) throw new PdfSigningError('证书文件过大，不是有效的 PKCS#12 文件。');
  if (typeof passphrase !== 'string') throw new PdfSigningError('证书密码格式不正确。', { status: 400 });

  const info = readP12(cert, passphrase);
  const normalizedReason = String(reason || '').trim().slice(0, 500);
  const normalizedLocation = String(location || '').trim().slice(0, 200);
  const normalizedTime = signingTime instanceof Date && !Number.isNaN(signingTime.getTime()) ? signingTime : new Date();
  let doc;
  try {
    doc = await PDFDocument.load(pdf, { updateMetadata: false });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/encrypt|password/i.test(message)) {
      throw new PdfSigningError('这份 PDF 已加密，请先用正确密码打开并另存一份未加密的副本，再进行证书签名。', {
        code: 'ENCRYPTED_PDF',
      });
    }
    throw new PdfSigningError('无法读取这份 PDF，文件可能已损坏。', { code: 'INVALID_PDF' });
  }
  const count = doc.getPageCount();
  const index = Number.isInteger(Number(pageIndex)) ? Number(pageIndex) : 0;
  if (index < 0 || index >= count) throw new PdfSigningError('要签名的 PDF 页码不存在。', { status: 400, code: 'INVALID_PAGE' });
  const page = doc.getPage(index);
  const { width, height } = page.getSize();
  const boxWidth = Math.max(120, Math.min(260, width - 48));
  const boxHeight = 58;
  const boxX = Math.max(24, width - boxWidth - 32);
  const boxY = 32;

  try {
    if (renderAppearance) {
      // The empty widget appearance will be signed. Draw a quiet label behind
      // it too so viewers that do not render signature appearances still show
      // where the certificate signature is anchored.
      const font = await doc.embedFont(StandardFonts.Helvetica);
      const bold = await doc.embedFont(StandardFonts.HelveticaBold);
      page.drawRectangle({
        x: boxX,
        y: boxY,
        width: boxWidth,
        height: boxHeight,
        color: rgb(0.985, 0.985, 0.98),
        borderColor: rgb(0.55, 0.58, 0.62),
        borderWidth: 0.7,
      });
      page.drawText('DIGITALLY SIGNED', {
        x: boxX + 8, y: boxY + boxHeight - 15, size: 7.5, font: bold, color: rgb(0.22, 0.25, 0.3),
      });
      const signer = asciiLabel(info.signerName, 'Certificate signer').slice(0, 44);
      page.drawText(signer, {
        x: boxX + 8, y: boxY + boxHeight - 29, size: 9.5, font, color: rgb(0.08, 0.11, 0.15),
      });
      page.drawText(dateLabel(normalizedTime), {
        x: boxX + 8, y: boxY + 17, size: 7.5, font, color: rgb(0.38, 0.42, 0.47),
      });
      page.drawText(asciiLabel(normalizedReason).slice(0, 46), {
        x: boxX + 8, y: boxY + 6, size: 7, font, color: rgb(0.38, 0.42, 0.47),
      });
    }
    pdflibAddPlaceholder({
      pdfDoc: doc,
      pdfPage: page,
      name: info.signerName,
      reason: normalizedReason,
      location: normalizedLocation,
      contactInfo: '',
      signingTime: normalizedTime,
      signatureLength: SIGNATURE_PLACEHOLDER,
      widgetRect: [boxX, boxY, boxX + boxWidth, boxY + boxHeight],
      appName: 'DSH Literature Knowledge Base',
    });
    // Register a readable name on the signature widget. The original library
    // uses Signature1; changing it helps the viewer's Signatures panel.
    const fields = doc.catalog.get(PDFName.of('AcroForm'));
    const acro = doc.context.lookup(fields);
    const fieldArray = acro?.get?.(PDFName.of('Fields'));
    const lastFieldRef = fieldArray?.get?.(fieldArray.size() - 1);
    const lastField = lastFieldRef ? doc.context.lookup(lastFieldRef) : null;
    if (lastField && lastField.get) lastField.set(PDFName.of('T'), PDFString.of('CertificateSignature'));
    const prepared = Buffer.from(await doc.save({ useObjectStreams: false }));
    const signer = new P12Signer(cert, { passphrase });
    const signed = await signpdf.sign(prepared, signer, normalizedTime);
    return {
      bytes: signed,
      signerName: info.signerName,
      subject: info.subject,
      issuer: info.issuer,
      validFrom: info.validFrom,
      validTo: info.validTo,
      expired: info.expired,
      notYetValid: info.notYetValid,
      fingerprint: info.fingerprint,
      signedAt: normalizedTime.toISOString(),
      pageIndex: index,
    };
  } catch (error) {
    if (error instanceof PdfSigningError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    if (/invalid password|MAC|password/i.test(message)) {
      throw new PdfSigningError('证书密码不正确，无法使用该证书签名。', { code: 'INVALID_CERTIFICATE_PASSWORD' });
    }
    throw new PdfSigningError(`证书签名失败：${message || '未知错误'}`, { code: 'PDF_SIGNING_FAILED' });
  }
}

/**
 * Read a small multipart/form-data request without writing the upload to disk.
 * Returns Buffer values for file parts and strings for ordinary fields.
 */
export function parseMultipartFormData(body, contentType) {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(contentType || ''));
  const boundaryText = match?.[1] || match?.[2]?.trim();
  if (!boundaryText) throw new PdfSigningError('签名请求格式不正确（缺少 multipart boundary）。', { status: 400 });
  const boundary = Buffer.from(`--${boundaryText}`);
  const crlf = Buffer.from('\r\n');
  const separator = Buffer.from('\r\n\r\n');
  const fields = Object.create(null);
  let cursor = buffer.indexOf(boundary);
  if (cursor < 0) throw new PdfSigningError('签名请求格式不正确（找不到 multipart 起始边界）。', { status: 400 });
  let guard = 0;
  while (cursor >= 0 && guard < 32) {
    guard += 1;
    cursor += boundary.length;
    if (buffer[cursor] === 45 && buffer[cursor + 1] === 45) break;
    if (buffer[cursor] === 13 && buffer[cursor + 1] === 10) cursor += 2;
    const headerEnd = buffer.indexOf(separator, cursor);
    if (headerEnd < 0) throw new PdfSigningError('签名请求的 multipart 头部不完整。', { status: 400 });
    const headerText = buffer.subarray(cursor, headerEnd).toString('latin1');
    const next = buffer.indexOf(boundary, headerEnd + separator.length);
    if (next < 0) throw new PdfSigningError('签名请求的 multipart 内容不完整。', { status: 400 });
    const name = /name="([^"]+)"/i.exec(headerText)?.[1];
    if (name) {
      // Browser FormData ends each part with CRLF before the next boundary.
      let dataEnd = next;
      if (dataEnd >= headerEnd + separator.length + 2
        && buffer[dataEnd - 2] === 13 && buffer[dataEnd - 1] === 10) dataEnd -= 2;
      const data = buffer.subarray(headerEnd + separator.length, dataEnd);
      if (/filename="/i.test(headerText)) fields[name] = Buffer.from(data);
      else fields[name] = data.toString('utf8');
    }
    cursor = next;
  }
  return fields;
}
