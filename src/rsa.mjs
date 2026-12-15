import { constants as cryptoConstants, createPublicKey, publicEncrypt } from "node:crypto";
import { RSA_PUBLIC_KEYS } from "./constants.mjs";

const keyCache = new Map();

function keyObjectFor(publicKeyBase64) {
  const raw = String(publicKeyBase64 ?? "").trim();
  if (!raw) throw new Error("缺少 RSA 公钥");
  let key = keyCache.get(raw);
  if (key) return key;
  const body = raw.match(/.{1,64}/g)?.join("\n") ?? raw;
  const pem = `-----BEGIN PUBLIC KEY-----\n${body}\n-----END PUBLIC KEY-----`;
  key = createPublicKey(pem);
  keyCache.set(raw, key);
  return key;
}

export function encryptWithPublicKey(value, publicKeyBase64) {
  const input = Buffer.from(String(value ?? ""), "utf8");
  if (input.length === 0) throw new Error("待加密内容为空");
  return publicEncrypt(
    {
      key: keyObjectFor(publicKeyBase64),
      padding: cryptoConstants.RSA_PKCS1_PADDING,
    },
    input,
  ).toString("base64");
}

export function validatePhone(phone) {
  const value = String(phone ?? "").trim();
  if (!/^1[3-9]\d{9}$/.test(value)) {
    throw new Error("请输入正确的 11 位中国大陆手机号");
  }
  return value;
}

export function encryptPhoneForSms(phone) {
  return encryptWithPublicKey(validatePhone(phone), RSA_PUBLIC_KEYS.login);
}

export function encryptPhoneForCheck(phone) {
  return encryptWithPublicKey(validatePhone(phone), RSA_PUBLIC_KEYS.check);
}
