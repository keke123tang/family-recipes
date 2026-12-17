import { createHost, joinRoom } from 'lan-link';
import { QrScanner, decodeQrImage } from 'lan-link/scanner';
import { squish } from 'squish-image';
import QRCode from 'qrcode';

// 由 esbuild 打包成一个普通的 IIFE 脚本，供浏览器直接通过 <script> 加载。
// 页面运行时不需要 node_modules，也不需要构建工具；只有升级依赖后需要重新执行
// `pnpm build:vendor` 生成 vendor/family-menu-libs.js。
window.FamilyMenuLibs = Object.freeze({
  createHost,
  joinRoom,
  QrScanner,
  decodeQrImage,
  squish,
  QRCode,
});
