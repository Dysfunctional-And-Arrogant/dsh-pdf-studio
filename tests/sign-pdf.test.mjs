import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { PDFDocument } from 'pdf-lib';
import {
  PdfSigningError,
  parseMultipartFormData,
  signPdfWithP12,
} from '../sign-pdf.js';

const require = createRequire(import.meta.url);
const forge = require('node-forge');
const { extractSignature } = require('@signpdf/utils');

const PASSWORD = 'correct horse battery staple';
const SIGNING_TIME = new Date('2026-12-23T08:00:00.000Z');
const DEMO = new URL('./demo.pdf', import.meta.url);

function makeCertificateBundle({ password = PASSWORD, notBefore, notAfter, name = 'DSH Test Signer' } = {}) {
  const keys = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 65537 });
  const certificate = forge.pki.createCertificate();
  certificate.publicKey = keys.publicKey;
  certificate.serialNumber = `01${crypto.randomBytes(8).toString('hex')}`;
  certificate.validity.notBefore = notBefore || new Date(Date.now() - 24 * 60 * 60 * 1000);
  certificate.validity.notAfter = notAfter || new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
  const attributes = [
    { name: 'commonName', value: name },
    { name: 'organizationName', value: 'DSH Local Tests' },
  ];
  certificate.setSubject(attributes);
  certificate.setIssuer(attributes);
  certificate.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true },
  ]);
  certificate.sign(keys.privateKey, forge.md.sha256.create());
  const p12 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [certificate], password, { algorithm: '3des' });
  return Buffer.from(forge.asn1.toDer(p12).getBytes(), 'binary');
}

function makeMultipart(boundary, fields) {
  const chunks = [];
  for (const [name, value] of Object.entries(fields)) {
    const isFile = Buffer.isBuffer(value) || value instanceof Uint8Array;
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"${isFile ? '; filename="upload.bin"' : ''}\r\n`
      + `Content-Type: ${isFile ? 'application/octet-stream' : 'text/plain; charset=utf-8'}\r\n\r\n`,
    ));
    chunks.push(Buffer.from(value));
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return Buffer.concat(chunks);
}

function verifyDetachedCms(signedPdf) {
  const extracted = extractSignature(signedPdf);
  const root = forge.asn1.fromDer(extracted.signature, { parseAllBytes: false });
  assert.equal(forge.asn1.derToOid(root.value[0].value), forge.pki.oids.signedData);
  const signedData = root.value[1].value[0];
  assert.equal(forge.asn1.derToOid(signedData.value[2].value[0].value), forge.pki.oids.data);
  const signerInfos = signedData.value.at(-1);
  assert.equal(signerInfos.type, forge.asn1.Type.SET);
  const signerInfo = signerInfos.value[0];
  const authAttributes = signerInfo.value.find(
    (node) => node.tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && node.type === 0,
  );
  assert.ok(authAttributes, 'the CMS signer must contain authenticated attributes');
  const attributes = authAttributes.value.map((attribute) => forge.asn1.derToOid(attribute.value[0].value));
  for (const oid of [forge.pki.oids.contentType, forge.pki.oids.messageDigest, forge.pki.oids.signingTime]) {
    assert.ok(attributes.includes(oid), `missing CMS signed attribute ${oid}`);
  }
  const messageDigest = authAttributes.value
    .find((attribute) => forge.asn1.derToOid(attribute.value[0].value) === forge.pki.oids.messageDigest)
    .value[1].value[0].value;
  const computedDigest = crypto.createHash('sha256').update(extracted.signedData).digest();
  assert.equal(Buffer.from(messageDigest, 'binary').toString('hex'), computedDigest.toString('hex'),
    'the CMS message digest must match the ByteRange-covered PDF bytes');

  const certificateNode = signedData.value.find(
    (node) => node.tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && node.type === 0,
  ).value[0];
  const signerCertificate = forge.pki.certificateFromAsn1(certificateNode);
  const publicKey = crypto.createPublicKey(forge.pki.publicKeyToPem(signerCertificate.publicKey));
  // RFC 5652 signs the DER encoding of SignedAttributes with the universal SET tag.
  const signedAttributes = forge.asn1.create(
    forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, authAttributes.value,
  );
  const signedAttributesBytes = Buffer.from(forge.asn1.toDer(signedAttributes).getBytes(), 'binary');
  const encryptedDigest = signerInfo.value.at(-1).value;
  assert.equal(
    crypto.verify('sha256', signedAttributesBytes, publicKey, Buffer.from(encryptedDigest, 'binary')),
    true,
    'the RSA signature in the CMS SignerInfo must verify with the signer certificate',
  );
  return { extracted, signerCertificate };
}

test('parseMultipartFormData keeps binary files and UTF-8 metadata', () => {
  const pdf = Buffer.from('%PDF-1.7\r\nnot really a file\r\n\x00\xff');
  const certificate = crypto.randomBytes(1024);
  const body = makeMultipart('----dshBoundary9f13', {
    pdf,
    certificate,
    passphrase: '口令 for certificate',
    pageIndex: '2',
    reason: '已核对原文',
    location: '北京',
  });
  const fields = parseMultipartFormData(body, 'multipart/form-data; boundary=----dshBoundary9f13');
  assert.deepEqual(fields.pdf, pdf);
  assert.deepEqual(fields.certificate, certificate);
  assert.equal(fields.passphrase, '口令 for certificate');
  assert.equal(fields.pageIndex, '2');
  assert.equal(fields.reason, '已核对原文');
  assert.equal(fields.location, '北京');
  assert.throws(
    () => parseMultipartFormData(Buffer.from('not multipart'), 'text/plain'),
    (error) => error instanceof PdfSigningError && error.status === 400 && error.code === 'PDF_SIGNING_FAILED',
  );
});

test('PKCS#12 signing fails clearly for a wrong passphrase', async () => {
  const pdfBytes = await readFile(DEMO);
  const certificateBytes = makeCertificateBundle();
  await assert.rejects(
    () => signPdfWithP12({ pdfBytes, certificateBytes, passphrase: 'wrong' }),
    (error) => error instanceof PdfSigningError && error.code === 'INVALID_CERTIFICATE_PASSWORD',
  );
});

test('a PKCS#12 signature is embedded, the PDF still opens, and the detached CMS verifies', async () => {
  const pdfBytes = await readFile(DEMO);
  const certificateBytes = makeCertificateBundle();
  const result = await signPdfWithP12({
    pdfBytes,
    certificateBytes,
    passphrase: PASSWORD,
    reason: 'Local test signature',
    location: 'Beijing',
    pageIndex: 1,
    signingTime: SIGNING_TIME,
  });
  assert.equal(result.signerName, 'DSH Test Signer');
  assert.equal(result.subject, 'CN=DSH Test Signer, O=DSH Local Tests');
  assert.equal(result.signedAt, SIGNING_TIME.toISOString());
  assert.equal(result.pageIndex, 1);
  assert.equal(result.expired, false);
  assert.equal(result.notYetValid, false);
  assert.match(result.fingerprint, /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  assert.ok(result.bytes.length > pdfBytes.length);

  const signedText = result.bytes.toString('latin1');
  assert.ok(signedText.includes('/SubFilter /adbe.pkcs7.detached'));
  const loaded = await PDFDocument.load(result.bytes, { updateMetadata: false });
  assert.equal(loaded.getPageCount(), 3);
  const fields = loaded.getForm().getFields();
  assert.deepEqual(fields.map((field) => field.getName()), ['CertificateSignature']);
  const { extracted, signerCertificate } = verifyDetachedCms(result.bytes);
  assert.equal(extracted.ByteRange[0], 0);
  assert.equal(extracted.ByteRange[2] + extracted.ByteRange[3], result.bytes.length,
    'the ByteRange must cover the signed file through EOF');
  assert.equal(signerCertificate.subject.getField('CN').value, 'DSH Test Signer');
  assert.deepEqual(pdfBytes, await readFile(DEMO), 'the original PDF bytes must remain untouched');
});

test('certificate signing rejects missing certificates and invalid pages', async () => {
  const pdfBytes = await readFile(DEMO);
  const certificateBytes = makeCertificateBundle();
  await assert.rejects(
    () => signPdfWithP12({ pdfBytes, certificateBytes, passphrase: PASSWORD, pageIndex: 99 }),
    (error) => error instanceof PdfSigningError && error.code === 'INVALID_PAGE',
  );
  await assert.rejects(
    () => signPdfWithP12({ pdfBytes, certificateBytes: Buffer.alloc(0), passphrase: PASSWORD }),
    (error) => error instanceof PdfSigningError && error.code === 'MISSING_CERTIFICATE',
  );
});
