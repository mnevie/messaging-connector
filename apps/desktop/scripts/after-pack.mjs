import fs from "node:fs";
import path from "node:path";

const ARCH_NAMES = {
  1: "x64",
  3: "arm64",
  4: "universal",
};

const MACHO_MAGIC_64_LE = 0xcffaedfe;
const MACHO_MAGIC_64_BE = 0xfeedfacf;
const MACHO_MAGIC_32_LE = 0xcefaedfe;
const MACHO_MAGIC_32_BE = 0xfeedface;
const MACHO_FAT_MAGIC = 0xcafebabe;
const MACHO_FAT_CIGAM = 0xbebafeca;

const CPU_TYPE_X86 = 0x00000007;
const CPU_TYPE_X86_64 = 0x01000007;
const CPU_TYPE_ARM64 = 0x0100000c;

function cpuTypeName(cpuType) {
  if (cpuType === CPU_TYPE_ARM64) return "arm64";
  if (cpuType === CPU_TYPE_X86_64) return "x86_64";
  if (cpuType === CPU_TYPE_X86) return "i386";
  return `0x${cpuType.toString(16)}`;
}

function inspectMachOFile(filePath) {
  let fd;
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.size < 8) {
      return null;
    }
    fd = fs.openSync(filePath, "r");
    const header = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, header, 0, 16, 0);
    if (bytesRead < 8) {
      return null;
    }

    const magicLE = header.readUInt32LE(0);
    const magicBE = header.readUInt32BE(0);

    if (magicLE === MACHO_MAGIC_64_LE || magicBE === MACHO_MAGIC_64_BE) {
      const littleEndian = magicLE === MACHO_MAGIC_64_LE;
      const cpuType = littleEndian ? header.readUInt32LE(4) : header.readUInt32BE(4);
      return [cpuTypeName(cpuType)];
    }

    if (magicLE === MACHO_MAGIC_32_LE || magicBE === MACHO_MAGIC_32_BE) {
      const littleEndian = magicLE === MACHO_MAGIC_32_LE;
      const cpuType = littleEndian ? header.readUInt32LE(4) : header.readUInt32BE(4);
      return [cpuTypeName(cpuType)];
    }

    if (magicBE === MACHO_FAT_MAGIC || magicLE === MACHO_FAT_CIGAM) {
      // Fat headers are big-endian; distinguish from Java .class (0xcafebabe) via nfat_arch < 20 and file size check.
      const nfatArch = header.readUInt32BE(4);
      if (nfatArch === 0 || nfatArch >= 20) {
        return null;
      }
      const fatBufSize = 8 + nfatArch * 20;
      if (stat.size < fatBufSize) {
        return null;
      }
      const fatBuf = Buffer.alloc(fatBufSize);
      const fatRead = fs.readSync(fd, fatBuf, 0, fatBufSize, 0);
      if (fatRead < fatBufSize) {
        return null;
      }
      const archs = [];
      for (let i = 0; i < nfatArch; i += 1) {
        const cpuType = fatBuf.readUInt32BE(8 + i * 20);
        archs.push(cpuTypeName(cpuType));
      }
      return archs;
    }

    return null;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

function walkFiles(rootDir) {
  const results = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        results.push(fullPath);
      }
    }
  }
  return results;
}

function pruneForeignPrebuilds(unpackedNodeModulesDir, platformName, archName) {
  const expectedPrebuildName = `${platformName}-${archName}.node`;
  const prebuildsDir = path.join(
    unpackedNodeModulesDir,
    "better-sqlite3-multiple-ciphers",
    "prebuilds",
  );
  if (!fs.existsSync(prebuildsDir)) {
    throw new Error(`Expected better-sqlite3-multiple-ciphers prebuilds dir at ${prebuildsDir}`);
  }
  const entries = fs.readdirSync(prebuildsDir, { withFileTypes: true });
  let keptExpected = false;
  for (const entry of entries) {
    const fullPath = path.join(prebuildsDir, entry.name);
    if (entry.name === expectedPrebuildName && entry.isFile()) {
      keptExpected = true;
    } else {
      fs.rmSync(fullPath, { recursive: true, force: true });
    }
  }
  if (!keptExpected) {
    throw new Error(
      `Missing expected native prebuild ${expectedPrebuildName} in ${prebuildsDir}`,
    );
  }

  const expectedSqliteVecDir = `sqlite-vec-${platformName}-${archName}`;
  const topEntries = fs.readdirSync(unpackedNodeModulesDir, { withFileTypes: true });
  for (const entry of topEntries) {
    if (entry.name.startsWith("sqlite-vec-") && entry.name !== expectedSqliteVecDir) {
      fs.rmSync(path.join(unpackedNodeModulesDir, entry.name), { recursive: true, force: true });
    }
  }
}

function assertArm64OnlyMachO(appBundleDir) {
  const offending = [];
  for (const filePath of walkFiles(appBundleDir)) {
    const archs = inspectMachOFile(filePath);
    if (!archs) {
      continue;
    }
    const invalid = archs.filter((a) => a !== "arm64");
    if (invalid.length > 0) {
      offending.push(`${path.relative(appBundleDir, filePath)} (${archs.join(", ")})`);
    }
  }
  if (offending.length > 0) {
    throw new Error(
      `Detected non-arm64 Mach-O binaries in macOS arm64 bundle:\n${offending.join("\n")}`,
    );
  }
}

export default async function afterPack(context) {
  const platformName = context.electronPlatformName;
  const archName = ARCH_NAMES[context.arch];
  if (!archName) {
    throw new Error(`Unsupported electron-builder arch enum value: ${String(context.arch)}`);
  }

  const unpackedNodeModulesDir =
    platformName === "darwin"
      ? path.join(
          context.appOutDir,
          `${context.packager.appInfo.productFilename}.app`,
          "Contents",
          "Resources",
          "app.asar.unpacked",
          "node_modules",
        )
      : path.join(context.appOutDir, "resources", "app.asar.unpacked", "node_modules");

  if (!fs.existsSync(unpackedNodeModulesDir)) {
    throw new Error(`Missing unpacked node_modules directory: ${unpackedNodeModulesDir}`);
  }

  if (archName !== "universal") {
    pruneForeignPrebuilds(unpackedNodeModulesDir, platformName, archName);
  }

  if (platformName === "darwin") {
    if (archName !== "arm64") {
      throw new Error(`macOS builds must target arm64 only (got ${archName}).`);
    }
    const appBundleDir = path.join(
      context.appOutDir,
      `${context.packager.appInfo.productFilename}.app`,
    );
    assertArm64OnlyMachO(appBundleDir);
  }
}
