import { execFileSync, spawnSync, type ExecFileSyncOptions } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { createNodeDvdSubtitleScanner } from "../src/dvd-subtitle-scanner.js";
import { createHandBrakeSubtitleProvenanceParser } from "../src/handbrake-subtitle-provenance.js";
import { createNodeEncodeOutputValidator } from "../src/encode-output-validator.js";
import { syntheticBitmapSubtitle } from "./browser-rendition-media.test-support.js";

function run(executable: string, args: string[]) {
  return execFileSync(executable, args, { encoding: "utf8", timeout: 120_000, maxBuffer: 4 * 1024 * 1024, stdio: "pipe" });
}

function dvdWithLargeCaptions(directory: string): string {
  const options: ExecFileSyncOptions = {
    cwd: directory, timeout: 120_000, maxBuffer: 8 * 1024 * 1024, stdio: "pipe",
    env: { ...process.env, VIDEO_FORMAT: "NTSC" },
  };
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=s=720x480:r=30000/1001",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "6",
    "-target", "ntsc-dvd", "-threads", "1", "video.mpg"], options);
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "color=black:s=160x32,drawbox=x=4:y=4:w=152:h=24:color=white:t=fill",
    "-frames:v", "1", "-threads", "1", "subtitle.png"], options);

  // The English large-caption track has a forced cue so search can select it
  // without relying on relative hit counts on this short DVD. The French
  // track has the same display type and stays outside the search.
  let video = readFileSync(join(directory, "video.mpg"));
  for (const [track, cueCount] of [20, 1, 1].entries()) {
    const cues = Array.from({ length: cueCount }, (_, cue) => {
      const start = 0.5 + cue * 0.25;
      const forced = track === 1 ? ' force="yes"' : "";
      return `<spu start="00:00:0${start.toFixed(3)}" end="00:00:0${(start + 0.1).toFixed(3)}" image="subtitle.png" xoffset="280" yoffset="400"${forced} />`;
    });
    writeFileSync(join(directory, "subtitles.xml"), `<subpictures><stream>${cues.join("")}</stream></subpictures>`);
    video = Buffer.from(execFileSync("spumux", ["-s", String(track), "subtitles.xml"], { ...options, input: video }));
  }
  writeFileSync(join(directory, "subtitled.mpg"), video);
  writeFileSync(join(directory, "dvd.xml"),
    '<dvdauthor dest="dvd"><vmgm /><titleset><titles><video format="ntsc" aspect="4:3" />'
    + '<audio lang="en" /><subpicture lang="en" /><subpicture lang="en" content="large_cc" />'
    + '<subpicture lang="fr" content="large_cc" /><pgc><vob file="subtitled.mpg" /></pgc>'
    + '</titles></titleset></dvdauthor>');
  execFileSync("dvdauthor", ["-x", "dvd.xml"], options);
  execFileSync("genisoimage", ["-quiet", "-udf", "-dvd-video", "-V", "SYNTHETIC", "-o", "source.iso", "dvd"], options);
  return join(directory, "source.iso");
}

// Generate VobSub with FFmpeg, then change its SPU display-start command to
// forced-start for selected cues. The same DVD packet control commands are
// decoded by HandBrake, rather than simulating its scan or mux results.
function bitmapTrack(directory: string, name: string, cues: number, forcedCues: number) {
  const sup = join(directory, `${name}.sup`);
  const mkv = join(directory, `${name}.mkv`);
  const raw = join(directory, `${name}.bin`);
  writeFileSync(sup, syntheticBitmapSubtitle(cues, cues > 2 ? 18_000 : 90_000, 4_500));
  run("ffmpeg", ["-v", "error", "-copyts", "-fix_sub_duration", "-i", sup, "-c:s", "dvdsub", mkv]);
  run("ffmpeg", ["-v", "error", "-i", mkv, "-map", "0:s:0", "-c", "copy", "-f", "data", raw]);
  const packets = readFileSync(raw);
  const media = readFileSync(mkv);
  let offset = 0;
  let searchOffset = 0;
  let count = 0;
  while (offset < packets.length) {
    const size = packets.readUInt16BE(offset);
    expect(size).toBeGreaterThan(8);
    const packet = packets.subarray(offset, offset + size);
    const position = media.indexOf(packet, searchOffset);
    expect(position).toBeGreaterThanOrEqual(searchOffset);
    let command = packet.readUInt16BE(2) + 4;
    const operandBytes: Record<number, number> = { 3: 2, 4: 2, 5: 6, 6: 4 };
    while (packet[command] !== 1) {
      const bytes = operandBytes[packet[command]!];
      expect(bytes).toBeDefined();
      command += 1 + bytes!;
    }
    if (count < forcedCues) media[position + command] = 0;
    searchOffset = position + size;
    offset += size;
    count++;
  }
  expect(count).toBe(cues);
  writeFileSync(mkv, media);
  return mkv;
}

it.runIf(process.env.RIP_DVD_TEST_HANDBRAKE_SUBTITLE_MEDIA === "true")(
  "validates real HandBrake 1.9.2 search sanitization and Matroska dispositions",
  async () => {
    expect(run("HandBrakeCLI", ["--version"])).toMatch(/HandBrake 1\.9\.2\b/);
    const directory = mkdtempSync(join(tmpdir(), "synthetic-subtitle-gate-"));
    try {
      for (const scenario of [
        { name: "no-forced-hits", cues: 1, forced: 0, defaultTrack: true, kind: "source", forcedOnly: false, outputs: 2 },
        { name: "all-forced", cues: 1, forced: 1, defaultTrack: true, kind: "source", forcedOnly: true, outputs: 2 },
        { name: "partial-without-default", cues: 2, forced: 1, defaultTrack: false, kind: "foreign_audio_search", forcedOnly: true, outputs: 3 },
      ] as const) {
        const dense = bitmapTrack(directory, `${scenario.name}-dense`, 40, 0);
        const rare = bitmapTrack(directory, `${scenario.name}-rare`, scenario.cues, scenario.forced);
        const source = join(directory, `${scenario.name}-source.mkv`);
        const output = join(directory, `${scenario.name}-output.mkv`);
        run("ffmpeg", ["-v", "error", "-copyts", "-f", "lavfi", "-i", "color=size=160x90:rate=24",
          "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-i", dense, "-i", rare,
          "-map", "0:v:0", "-map", "1:a:0", "-map", "2:s:0", "-map", "3:s:0", "-t", "9",
          "-c:v", "mpeg2video", "-threads:v", "1", "-c:a", "ac3", "-c:s", "copy",
          "-metadata:s:a:0", "language=eng", "-metadata:s:s:0", "language=eng", "-metadata:s:s:1", "language=eng",
          source]);
        const encoded = spawnSync("HandBrakeCLI", ["-i", source, "-o", output, "-f", "av_mkv", "-e", "x264",
          "--encoder-preset", "ultrafast", "--subtitle", "scan,1,2", "--subtitle-forced=1", "--subtitle-burned=none",
          ...(scenario.defaultTrack ? ["--subtitle-default=1"] : [])],
        { encoding: "utf8", timeout: 120_000, maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
        expect(encoded.status, encoded.stderr).toBe(0);
        expect(encoded.stderr).toContain("Starting Task: Subtitle Scan");
        expect(encoded.stderr).toContain(`${scenario.cues} hits (${scenario.forced} forced)`);
        expect(encoded.stderr).toContain("Found a subtitle candidate");
        const parser = createHandBrakeSubtitleProvenanceParser();
        parser.push(encoded.stderr);
        const expectedVobSubStreams = [
          { sourceTrackNumber: 1, languageCode: "eng", title: null },
          { sourceTrackNumber: 2, languageCode: "eng", title: null },
        ];
        const provenance = parser.finish(expectedVobSubStreams);
        expect(provenance).toHaveLength(scenario.outputs);
        expect(provenance[0]).toEqual({ sourceTrackNumber: 2, kind: scenario.kind, selectedBySearch: true,
          forcedOnly: scenario.forcedOnly, default: scenario.defaultTrack });
        const probe = JSON.parse(run("ffprobe", ["-v", "error", "-select_streams", "s", "-count_packets",
          "-show_entries", "stream=nb_read_packets:stream_disposition=default,forced", "-of", "json", output]));
        expect(probe.streams).toHaveLength(scenario.outputs);
        expect(probe.streams[0]).toEqual({ nb_read_packets: "1", disposition: {
          default: Number(scenario.defaultTrack), forced: Number(scenario.defaultTrack),
        } });
        // The complete dense source remains after the selected rare source.
        expect(Number(probe.streams[1].nb_read_packets)).toBe(40);
        if (scenario.kind === "foreign_audio_search") expect(probe.streams[2].nb_read_packets).toBe("2");
        await expect(createNodeEncodeOutputValidator().prepareAndValidate(output, new AbortController().signal,
          { expectedVobSubStreams, vobSubProvenance: provenance, expectedDurationSeconds: 9 }))
          .resolves.toMatchObject({ decode: { completed: true } });
      }
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  }, 120_000,
);

it.runIf(process.env.RIP_DVD_TEST_HANDBRAKE_SUBTITLE_MEDIA === "true")(
  "restores a DVD VobSub title dropped by Foreign Audio Search without changing its packets or flags",
  async () => {
    const directory = mkdtempSync(join(tmpdir(), "synthetic-dvd-subtitles-"));
    try {
      const source = dvdWithLargeCaptions(directory);
      const output = join(directory, "output.mkv");
      const signal = new AbortController().signal;
      const scanner = createNodeDvdSubtitleScanner({
        runCommand: async (_, args) => ({ stdout: run("HandBrakeCLI", args.slice(args.indexOf("--no-dvdnav"))) }),
      });
      const title = "Closed Caption, Large Type";
      const expectedVobSubStreams = await scanner.scan(source, 1, signal);
      expect(expectedVobSubStreams).toEqual([
        { sourceTrackNumber: 1, languageCode: "eng", title: null },
        { sourceTrackNumber: 2, languageCode: "eng", title },
        { sourceTrackNumber: 3, languageCode: "fra", title },
      ]);
      const encoded = spawnSync("HandBrakeCLI", ["--no-dvdnav", "-t", "1", "--min-duration", "0",
        "-i", source, "-o", output, "--format", "av_mkv", "--preset", "HQ 480p30 Surround",
        "--all-subtitles", "--subtitle-burned=none"], { encoding: "utf8", timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
      expect(encoded.status, encoded.stderr).toBe(0);
      const scanEvidence = encoded.stderr.split("\n").filter((line) => /hits \(|subtitle candidate/.test(line));
      expect(scanEvidence).toEqual(expect.arrayContaining([
        expect.stringMatching(/Subtitle track 1 \(id 0x21bd\) .*: 1 hits \(1 forced\)$/),
        expect.stringContaining("Found a subtitle candidate with id 0x21bd (contains forced subs)"),
      ]));
      const finalPass = encoded.stderr.split("Starting Task: Encoding Pass").at(-1)!;
      expect(finalPass).toMatch(/subtitle track 1, .*\(track 1, id 0x21bd, Picture\).*\n\[\d\d:\d\d:\d\d\]\s+\* subtitle track 2,/);
      const parser = createHandBrakeSubtitleProvenanceParser();
      parser.push(encoded.stderr);
      const vobSubProvenance = parser.finish(expectedVobSubStreams);
      expect(vobSubProvenance.map((track) => [track.sourceTrackNumber, track.kind])).toEqual([
        [2, "source"], [1, "source"], [3, "source"],
      ]);
      expect(vobSubProvenance[0]).toMatchObject({ selectedBySearch: true, forcedOnly: true, default: true });
      const probe = () => JSON.parse(run("ffprobe", ["-v", "error", "-select_streams", "s", "-count_packets",
        "-show_entries", "stream=nb_read_packets:stream_tags=language,title:stream_disposition=default,forced",
        "-of", "json", output])).streams;
      const before = probe();
      expect(before).toEqual([
        { nb_read_packets: "1", tags: { language: "eng" }, disposition: { default: 1, forced: 1 } },
        { nb_read_packets: "20", tags: { language: "eng" }, disposition: { default: 0, forced: 0 } },
        { nb_read_packets: "1", tags: { language: "fre", title }, disposition: { default: 0, forced: 0 } },
      ]);
      const packetHashes = () => {
        const { packets }: { packets: { stream_index: number; data_hash: string }[] } = JSON.parse(run("ffprobe", [
          "-v", "error", "-select_streams", "s", "-show_packets", "-show_data_hash", "sha256",
          "-show_entries", "packet=stream_index,data_hash", "-of", "json", output,
        ]));
        return packets.sort((first, second) => first.stream_index - second.stream_index);
      };
      const originalPackets = packetHashes();
      await expect(createNodeEncodeOutputValidator().prepareAndValidate(output, signal,
        { expectedVobSubStreams, vobSubProvenance, expectedDurationSeconds: 6 }))
        .resolves.toMatchObject({ decode: { completed: true } });
      expect(probe()).toEqual([
        { ...before[0], tags: { ...before[0].tags, title } }, before[1], before[2],
      ]);
      expect(packetHashes()).toEqual(originalPackets);
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  }, 120_000,
);
