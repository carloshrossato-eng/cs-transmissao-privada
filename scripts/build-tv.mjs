// Gera o APK do app da TV Box (apps/tv) sem Android Studio/Gradle:
// aapt2 (recursos) → javac → d8 (dex) → zipalign → apksigner.
//
// Requisitos (pasta ANDROID_TOOLS, padrão E:\android-tools):
//   jdk\                          JDK 17
//   sdk\platforms\android-34\     plataforma
//   sdk\build-tools\34.0.0\       aapt2, d8, zipalign, apksigner
// A chave de assinatura fica FORA do repositório (ANDROID_TOOLS\cs-tv.keystore).
// Guarde-a: sem ela, a TV não aceita atualizar o app por cima (tem que desinstalar).
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const tools = process.env.ANDROID_TOOLS ?? 'E:\\android-tools';
const jdk = path.join(tools, 'jdk', 'bin');
const bt = path.join(tools, 'sdk', 'build-tools', '34.0.0');
const androidJar = path.join(tools, 'sdk', 'platforms', 'android-34', 'android.jar');
const app = path.join(root, 'apps', 'tv');
const out = path.join(root, 'release', 'tv-build');
const finalApk = path.join(root, 'release', 'CS_Transmissao_TV.apk');

for (const p of [jdk, bt, androidJar]) {
  if (!existsSync(p)) {
    console.error(`Não encontrei ${p}. Veja os requisitos no topo de scripts/build-tv.mjs.`);
    process.exit(1);
  }
}

const env = { ...process.env, JAVA_HOME: path.dirname(jdk), PATH: `${jdk};${process.env.PATH}` };
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', env, ...opts });
// .bat precisa passar pelo cmd
const runBat = (bat, args, opts = {}) => run('cmd.exe', ['/d', '/s', '/c', bat, ...args], opts);

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// 1) assets: telas + estilos do projeto + gerador de QR
const assets = path.join(out, 'assets');
cpSync(path.join(app, 'assets'), assets, { recursive: true });
cpSync(path.join(root, 'packages', 'ui-tokens', 'tokens.css'), path.join(assets, 'tokens.css'));
cpSync(path.join(root, 'node_modules', 'qrcode-generator', 'qrcode.js'), path.join(assets, 'qrcode.js'));

// 2) recursos e manifesto
const resZip = path.join(out, 'res.zip');
run(path.join(bt, 'aapt2.exe'), ['compile', '--dir', path.join(app, 'res'), '-o', resZip]);
const baseApk = path.join(out, 'base.apk');
run(path.join(bt, 'aapt2.exe'), [
  'link', '-I', androidJar, '--manifest', path.join(app, 'AndroidManifest.xml'),
  '-A', assets, '-o', baseApk, resZip,
]);

// 3) Java → .class → .dex
const classes = path.join(out, 'classes');
mkdirSync(classes);
const sources = [];
const walk = (d) => {
  for (const f of readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, f.name);
    if (f.isDirectory()) walk(p);
    else if (p.endsWith('.java')) sources.push(p);
  }
};
walk(path.join(app, 'src'));
run(path.join(jdk, 'javac.exe'), [
  '-source', '8', '-target', '8', '-Xlint:-options', '-encoding', 'UTF-8',
  '-bootclasspath', androidJar, '-d', classes, ...sources,
]);
const classFiles = [];
const walkClasses = (d) => {
  for (const f of readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, f.name);
    if (f.isDirectory()) walkClasses(p);
    else if (p.endsWith('.class')) classFiles.push(p);
  }
};
walkClasses(classes);
const dexDir = path.join(out, 'dex');
mkdirSync(dexDir);
runBat(path.join(bt, 'd8.bat'), ['--release', '--min-api', '24', '--lib', androidJar, '--output', dexDir, ...classFiles]);

// 4) junta o dex no APK (aapt "add" não recomprime os outros arquivos)
run(path.join(bt, 'aapt.exe'), ['add', baseApk, 'classes.dex'], { cwd: dexDir });

// 5) alinhamento + assinatura
const aligned = path.join(out, 'aligned.apk');
run(path.join(bt, 'zipalign.exe'), ['-p', '-f', '4', baseApk, aligned]);

const ks = path.join(tools, 'cs-tv.keystore');
const ksPassFile = path.join(tools, 'cs-tv.keystore.senha.txt');
if (!existsSync(ks)) {
  const pass = randomBytes(18).toString('base64url');
  writeFileSync(ksPassFile, pass);
  run(path.join(jdk, 'keytool.exe'), [
    '-genkeypair', '-keystore', ks, '-storepass', pass, '-keypass', pass, '-alias', 'cs-tv',
    '-keyalg', 'RSA', '-keysize', '3072', '-validity', '10000', '-dname', 'CN=CS Transmissao TV',
  ]);
}
const pass = readFileSync(ksPassFile, 'utf8').trim();
runBat(path.join(bt, 'apksigner.bat'), [
  'sign', '--ks', ks, '--ks-pass', `pass:${pass}`, '--ks-key-alias', 'cs-tv', '--out', finalApk, aligned,
]);
runBat(path.join(bt, 'apksigner.bat'), ['verify', finalApk]);
console.log(`\nAPK pronto: ${finalApk}`);
