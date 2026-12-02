// Endurece o executável empacotado com os "fuses" do Electron.
const path = require('node:path');
const { flipFuses, FuseVersion, FuseV1Options } = require('@electron/fuses');

exports.default = async function afterPack(context) {
  const exe = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.exe`);
  await flipFuses(exe, {
    version: FuseVersion.V1,
    resetAdHocDarwinSignature: false,
    [FuseV1Options.RunAsNode]: false, // ninguém usa o .exe como "node.exe"
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false, // ignora NODE_OPTIONS
    [FuseV1Options.EnableNodeCliInspectArguments]: false, // sem --inspect (depurador remoto)
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.OnlyLoadAppFromAsar]: true, // não carrega código solto ao lado do .exe
  });
  console.log('  • fuses aplicados', exe);
};
