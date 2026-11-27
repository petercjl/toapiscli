import {readFileSync} from 'node:fs';
export const PACKAGE = '@petercjl/toapiscli';
export const VERSION = JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;
export const NANO = 'gemini-nano-banana-2.1';
export const SUNBURST = 'gpt-image-2.6-sunburst';
export const MODELS = [NANO, SUNBURST];
export const AIPAI_BASE = 'https://aipaiai.cn/v1';
export const TOAPIS_REST = {cn:'https://toapis.cn/v1',com:'https://toapis.com/v1'};
export const ENDPOINTS = {cn:'https://api.toapis.cn/mcp',com:'https://api.toapis.com/mcp'};
