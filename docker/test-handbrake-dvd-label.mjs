// Generated media only. Run in the handbrake-dvd-scan-test Docker target.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "dvd-label-test-"));
function run(command, args, options = {}) {
  return execFileSync(command, args, {
    cwd: directory, encoding: "utf8", timeout: 120_000,
    maxBuffer: 4 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"], ...options,
  });
}

function crc16(bytes) {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = ((crc << 1) ^ ((crc & 0x8000) ? 0x1021 : 0)) & 0xffff;
    }
  }
  return crc;
}

function withLabel(original, label) {
  const iso = Buffer.from(original);
  let descriptors = 0;
  for (let offset = 0; offset < iso.length; offset += 2048) {
    const sector = iso.subarray(offset, offset + 2048);
    if (sector.readUInt16LE(0) !== 1 || sector.readUInt32LE(12) !== offset / 2048
        || sector[24] !== 8 || sector.toString("ascii", 25, 33) !== "TEST_DVD") continue;
    const bytes = Buffer.from(label, "latin1");
    assert.ok(bytes.length <= 30);
    sector.fill(0, 24, 56);
    sector[24] = 8; // UDF compressed Unicode, eight-bit code points.
    bytes.copy(sector, 25);
    sector[55] = bytes.length + 1;
    sector.writeUInt16LE(crc16(sector.subarray(16, 16 + sector.readUInt16LE(10))), 8);
    sector[4] = 0;
    sector[4] = sector.subarray(0, 16).reduce((sum, byte) => sum + byte, 0) & 0xff;
    descriptors++;
  }
  assert.equal(descriptors, 2, "patch only the generated main and reserve UDF descriptors");
  return iso;
}

function scan(command, path) {
  const stdout = run(command, ["--no-dvdnav", "--scan", "--json", "--title", "1",
    "--min-duration", "0", "--previews", "1:0", "-i", path]);
  const markers = [...stdout.matchAll(/^JSON Title Set: /gm)];
  assert.equal(markers.length, 1);
  return JSON.parse(stdout.slice(markers[0].index + markers[0][0].length));
}

function chapterTwoStart(image, startLba, sectorCount) {
  for (let block = 1; block < sectorCount; block++) {
    const offset = (startLba + block) * 2048;
    if (image.readUInt32BE(offset + 1024) === 0x1bf && image[offset + 1058] === 2) return block;
  }
  throw new Error("Authored DVD is missing its second chapter");
}

try {
  run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=black:s=720x480:r=30000/1001",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "3",
    "-target", "ntsc-dvd", "-threads", "1", "video.mpg"]);
  run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "color=black:s=160x32,drawbox=x=4:y=4:w=152:h=24:color=white:t=fill",
    "-frames:v", "1", "-threads", "1", "subtitle.png"]);
  writeFileSync(join(directory, "subtitles.xml"),
    '<subpictures><stream><spu start="00:00:00.500" end="00:00:01.500" image="subtitle.png" xoffset="280" yoffset="400" /></stream></subpictures>');
  writeFileSync(join(directory, "subtitled.mpg"), run("spumux", ["subtitles.xml"], {
    input: readFileSync(join(directory, "video.mpg")), encoding: "buffer",
  }));
  writeFileSync(join(directory, "dvd.xml"),
    '<dvdauthor dest="dvd"><vmgm /><titleset><titles><video format="ntsc" aspect="4:3" />'
    + '<audio lang="en" /><subpicture lang="fr" /><pgc><vob file="subtitled.mpg" chapters="0,1" /></pgc>'
    + '</titles></titleset></dvdauthor>');
  run("dvdauthor", ["-x", "dvd.xml"], { env: { ...process.env, VIDEO_FORMAT: "NTSC" } });
  run("genisoimage", ["-quiet", "-udf", "-dvd-video", "-V", "TEST_DVD", "-o", "base.iso", "dvd"]);
  const original = readFileSync(join(directory, "base.iso"));
  // The rescue reader receives the exact opened ISO used for SHA-256 verification.
  function inspectRescue(path) {
    const descriptor = openSync(path, "r");
    try {
      const result = spawnSync("/usr/local/bin/rip-dvd-preview-title", ["--inspect-rescue"], {
        stdio: ["ignore", "pipe", "pipe", descriptor], encoding: "utf8", timeout: 30_000,
      });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.split("\n").filter((line) => line.startsWith("SAVED_DVD_RESCUE"));
    } finally {
      closeSync(descriptor);
    }
  }
  const [inventory, path] = inspectRescue(join(directory, "base.iso"));
  assert.equal(inventory, "SAVED_DVD_RESCUE_TITLES 1");
  const savedPath = JSON.parse(path.slice("SAVED_DVD_RESCUE_PATH ".length));
  assert.equal(savedPath.titleNumber, 1);
  assert.equal(savedPath.chapterEnd, 2);
  assert.deepEqual(savedPath.navigation, { videoTitleSetNumber: 1, titleSetTitleNumber: 1, programChainNumber: 1 });
  function imageRange(fileName) {
    const file = readFileSync(join(directory, "dvd", "VIDEO_TS", fileName));
    const offset = original.indexOf(file);
    assert.ok(offset >= 0 && offset % 2048 === 0 && file.length % 2048 === 0);
    return { startLba: offset / 2048, sectorCount: file.length / 2048 };
  }
  const vobRange = imageRange("VTS_01_1.VOB");
  const firstChapterBlocks = chapterTwoStart(original, vobRange.startLba, vobRange.sectorCount);
  const firstChapter = { startLba: vobRange.startLba, sectorCount: firstChapterBlocks };
  const secondChapter = { startLba: vobRange.startLba + firstChapterBlocks, sectorCount: vobRange.sectorCount - firstChapterBlocks };
  assert.deepEqual(savedPath.sourceMap, {
    navigation: { complete: true, ranges: [imageRange("VIDEO_TS.IFO"), imageRange("VTS_01_0.IFO")] },
    chapters: [
      { complete: true, ranges: [firstChapter] },
      { complete: true, ranges: [secondChapter] },
    ],
  });

  // The first VOBU now claims payload in the second chapter despite intact IFO
  // bounds. Retain the identified NAV sector and the unaffected chapter.
  const inconsistentNav = Buffer.from(original);
  inconsistentNav.writeUInt32BE(firstChapterBlocks, vobRange.startLba * 2048 + 1039);
  const inconsistentNavPath = join(directory, "inconsistent-nav.iso");
  writeFileSync(inconsistentNavPath, inconsistentNav);
  const [, inconsistentPath] = inspectRescue(inconsistentNavPath);
  assert.deepEqual(JSON.parse(inconsistentPath.slice("SAVED_DVD_RESCUE_PATH ".length)).sourceMap.chapters, [
    { complete: false, ranges: [{ startLba: firstChapter.startLba, sectorCount: 1 }] },
    { complete: true, ranges: [secondChapter] },
  ]);

  // A fallback pointer to the next VOBU cannot rescue a premature primary
  // end-of-cell marker. HandBrake advances to the next cell in that case.
  const earlyEnd = Buffer.from(original);
  const navOffset = vobRange.startLba * 2048;
  const firstVobuBlocks = earlyEnd.readUInt32BE(navOffset + 1039) + 1;
  assert.ok(firstVobuBlocks < firstChapterBlocks);
  earlyEnd.writeUInt32BE(0x80000000 + firstVobuBlocks, navOffset + 1265); // DSI next_video
  earlyEnd.writeUInt32BE(0x3fffffff, navOffset + 1345); // DSI next_vobu
  const earlyEndPath = join(directory, "early-cell-end.iso");
  writeFileSync(earlyEndPath, earlyEnd);
  const [, earlyEndResult] = inspectRescue(earlyEndPath);
  assert.deepEqual(JSON.parse(earlyEndResult.slice("SAVED_DVD_RESCUE_PATH ".length)).sourceMap.chapters, [
    { complete: false, ranges: [{ startLba: firstChapter.startLba, sectorCount: firstVobuBlocks }] },
    { complete: true, ranges: [secondChapter] },
  ]);

  // Zeroed playback bytes preserve the address of the first unreadable NAV
  // sector without proving the rest of that chapter.
  const damagedLaterChapter = Buffer.from(original);
  damagedLaterChapter.fill(0, secondChapter.startLba * 2048,
    (secondChapter.startLba + secondChapter.sectorCount) * 2048);
  const damagedLaterPath = join(directory, "damaged-later-chapter.iso");
  writeFileSync(damagedLaterPath, damagedLaterChapter);
  const [, damagedLaterResult] = inspectRescue(damagedLaterPath);
  assert.deepEqual(JSON.parse(damagedLaterResult.slice("SAVED_DVD_RESCUE_PATH ".length)).sourceMap.chapters, [
    { complete: true, ranges: [firstChapter] },
    { complete: false, ranges: [{ startLba: secondChapter.startLba, sectorCount: 1 }] },
  ]);

  // This title reproduces a failed midpoint preview while the normal Encode
  // Job preview count still produces a valid scan of the title.
  run("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "color=c=blue:s=720x480:r=30000/1001",
    "-f", "lavfi", "-i", "sine=frequency=440", "-t", "6", "-target", "ntsc-dvd", "scan.mpg"]);
  writeFileSync(join(directory, "scan.xml"),
    '<dvdauthor dest="scan-dvd"><vmgm /><titleset><titles><video format="ntsc" aspect="4:3" />'
    + '<audio lang="en" /><pgc><vob file="scan.mpg" chapters="0,2,4" /></pgc></titles></titleset></dvdauthor>');
  run("dvdauthor", ["-x", "scan.xml"], { env: { ...process.env, VIDEO_FORMAT: "NTSC" } });
  run("genisoimage", ["-quiet", "-udf", "-dvd-video", "-V", "SYNTHETIC_SCAN", "-o", "scan.iso", "scan-dvd"]);
  const scanPath = join(directory, "scan.iso");
  const scanImage = readFileSync(scanPath);
  const scanVob = readFileSync(join(directory, "scan-dvd", "VIDEO_TS", "VTS_01_1.VOB"));
  const scanVobOffset = scanImage.indexOf(scanVob);
  assert.ok(scanVobOffset >= 0 && scanVobOffset % 2048 === 0);
  const scanChapterTwo = chapterTwoStart(scanImage, scanVobOffset / 2048, scanVob.length / 2048);
  scanImage.fill(0, scanVobOffset + scanChapterTwo * 2048, scanVobOffset + scanVob.length);
  writeFileSync(scanPath, scanImage);
  const { nodeDvdSubtitleScanner } = await import("/app/apps/encode-worker/dist/dvd-subtitle-scanner.js");
  const signal = new AbortController().signal;
  const descriptor = openSync(scanPath, "r");
  try {
    await assert.rejects(nodeDvdSubtitleScanner.scan("/proc/self/fd/3", 1, signal, descriptor));
    assert.deepEqual(await nodeDvdSubtitleScanner.scan("/proc/self/fd/3", 1, signal, descriptor, "encode_default"), []);
  } finally {
    closeSync(descriptor);
  }

  // Damage both generated copies of the title-set IFO while retaining the VMG
  // title table so the inspector can report a reason for the specific title.
  const damaged = Buffer.from(original);
  const ifo = readFileSync(join(directory, "dvd", "VIDEO_TS", "VTS_01_0.IFO"));
  let matches = 0;
  for (let offset = damaged.indexOf(ifo); offset !== -1; offset = damaged.indexOf(ifo, offset + ifo.length)) {
    damaged.fill(0, offset, offset + ifo.length);
    matches++;
  }
  assert.equal(matches, 2);
  const damagedPath = join(directory, "damaged-navigation.iso");
  writeFileSync(damagedPath, damaged);
  assert.deepEqual(inspectRescue(damagedPath), [
    "SAVED_DVD_RESCUE_TITLES 1",
    'SAVED_DVD_RESCUE_PATH {"titleNumber":1,"reason":"RESCUE_NAVIGATION_UNREADABLE"}',
  ]);

  const rescueFixtures = "/tmp/saved-dvd-rescue-fixtures";
  mkdirSync(rescueFixtures, { recursive: true });
  writeFileSync(join(rescueFixtures, "proved.iso"), original);
  writeFileSync(join(rescueFixtures, "unresolved.iso"), damaged);
  for (const label of ["TEST_DVD", "Café des étoiles", "Ã©", "ÿ".repeat(30)]) {
    const path = join(directory, "label.iso");
    const fixture = withLabel(original, label);
    writeFileSync(path, fixture);
    if (label === "Café des étoiles") {
      assert.deepEqual(scan("/usr/bin/HandBrakeCLI", path).TitleList, [],
        "negative control must reproduce HandBrake's non-UTF-8 title serialization failure");
    }
    const result = scan("/usr/local/bin/rip-dvd-handbrake", path);
    assert.equal(result.TitleList.length, 1, `complete title scan for ${label}`);
    const title = result.TitleList[0];
    assert.equal(title.Index, 1);
    assert.equal(title.Name, label);
    assert.equal(title.AudioList.length, 1);
    assert.equal(title.SubtitleList.length, 1);
    assert.equal(title.SubtitleList[0].TrackNumber, 1);
    assert.equal(title.SubtitleList[0].LanguageCode, "fra");
    assert.equal(title.SubtitleList[0].SourceName, "VOBSUB");
    assert.equal(title.SubtitleList[0].Format, "bitmap");
    const expectedVobSubStreams = await nodeDvdSubtitleScanner.scan(path, 1, new AbortController().signal);
    assert.deepEqual(expectedVobSubStreams, [{ languageCode: "fra", sourceTrackNumber: 1, title: null }],
      "worker must receive the complete subtitle expectation");
    if (label === "Café des étoiles") {
      const output = join(directory, "encoded.mkv");
      const descriptor = openSync(path, "r");
      const source = "/proc/self/fd/3";
      try {
        assert.deepEqual(await nodeDvdSubtitleScanner.scan(source, 1, new AbortController().signal, descriptor),
          expectedVobSubStreams, "the worker scan must accept the verified ISO descriptor");
        run("/usr/local/bin/rip-dvd-handbrake", ["--no-dvdnav", "-i", source, "-t", "1", "--angle", "1", "--chapters", "1-2",
          "-o", output, "-f", "av_mkv", "-e", "x264", "--encoder-preset", "ultrafast",
          "-q", "30", "-a", "1", "-E", "av_aac", "-s", "1", "--subtitle-burned=none"],
        { stdio: ["ignore", "pipe", "pipe", descriptor] });
      } finally {
        closeSync(descriptor);
      }
      const { nodeEncodeOutputValidator } = await import(
        "/app/apps/encode-worker/dist/encode-output-validator.js"
      );
      await nodeEncodeOutputValidator.prepareAndValidate(output, new AbortController().signal, {
        expectedDurationSeconds: 3, expectedVobSubStreams,
      });
      console.log("Descriptor-backed DVD encode passed the worker's output and subtitle validation");
    }
    assert.equal(createHash("sha256").update(readFileSync(path)).digest("hex"),
      createHash("sha256").update(fixture).digest("hex"), "scan must not mutate the ISO");
    console.log(`DVD JSON scan and subtitle metadata passed: ${label}`);
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
