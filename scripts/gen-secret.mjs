#!/usr/bin/env node
// Gera um segredo aleatório de 48 caracteres para MCP_SECRET_PATH.
// 36 bytes do gerador criptográfico em base64url = exatamente 48 caracteres [A-Za-z0-9_-],
// seguros para URL (~288 bits de entropia: inviável de adivinhar por força bruta).
import { randomBytes } from "node:crypto";

const secret = randomBytes(36).toString("base64url");
if (secret.length !== 48) throw new Error("tamanho inesperado");
console.log(secret);
