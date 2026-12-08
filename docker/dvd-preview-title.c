/* Prove the exact libdvdread title path before a sample reads content. Complex
 * multi-PGC and multi-angle paths fail explicitly until they can be represented.
 */
#include <dvdread/dvd_reader.h>
#include <dvdread/dvd_udf.h>
#include <dvdread/ifo_read.h>
#include <dvdread/nav_read.h>
#include <udfread/udfread.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <sys/stat.h>

static unsigned parse(const char *text) {
    char *end;
    errno = 0;
    unsigned long value = strtoul(text, &end, 10);
    if (errno || *text == '\0' || *end != '\0' || value == 0 || value > 65535)
        exit(EXIT_FAILURE);
    return (unsigned)value;
}
struct audio_mapping { unsigned source, physical, channels; const char *codec; };
struct subtitle_mapping { unsigned source, physical; const char *style; };
static void add_subtitle(struct subtitle_mapping *items, unsigned *count,
                         unsigned source, unsigned physical, const char *style) {
    for (unsigned i = 0; i < *count; i++) if (items[i].physical == physical) return;
    items[(*count)++] = (struct subtitle_mapping){source, physical, style};
}
struct title_path {
    const char *reason;
    ifo_handle_t *vts;
    pgc_t *pgc;
    ttu_t *parts;
    unsigned pgcn;
};

static struct title_path inspect_path(dvd_reader_t *dvd, const title_info_t *info) {
    struct title_path path = {0};
    if (info->nr_of_angles != 1) {
        path.reason = "RESCUE_ANGLE_UNSUPPORTED";
        return path;
    }
    path.reason = "RESCUE_NAVIGATION_UNREADABLE";
    if (!info->title_set_nr || info->title_set_nr > 99) return path;
    ifo_handle_t *vts = path.vts = ifoOpen(dvd, info->title_set_nr);
    if (!vts || !vts->vts_ptt_srpt || !vts->vts_ptt_srpt->title || !vts->vts_pgcit ||
        !vts->vts_pgcit->pgci_srp || !info->vts_ttn || info->vts_ttn > vts->vts_ptt_srpt->nr_of_srpts) return path;
    ttu_t *parts = path.parts = &vts->vts_ptt_srpt->title[info->vts_ttn - 1];
    if (!parts->ptt || !parts->nr_of_ptts) return path;
    unsigned pgcn = path.pgcn = parts->ptt[0].pgcn;
    if (!pgcn || pgcn > vts->vts_pgcit->nr_of_pgci_srp) return path;
    pgc_t *pgc = path.pgc = vts->vts_pgcit->pgci_srp[pgcn - 1].pgc;
    if (!pgc || !pgc->program_map || !pgc->cell_playback || !pgc->cell_position) return path;
    for (unsigned chapter = 0; chapter < parts->nr_of_ptts; chapter++) {
        unsigned program = parts->ptt[chapter].pgn;
        if (parts->ptt[chapter].pgcn != pgcn) {
            path.reason = "RESCUE_MULTIPLE_PROGRAM_CHAINS";
            return path;
        }
        if (!program || program > pgc->nr_of_programs || (chapter && program <= parts->ptt[chapter - 1].pgn)) return path;
    }
    for (unsigned program = 1; program <= pgc->nr_of_programs; program++) {
        unsigned cell = pgc->program_map[program - 1];
        if (!cell || cell > pgc->nr_of_cells || (program > 1 && cell <= pgc->program_map[program - 2])) return path;
    }
    for (unsigned cell = 0; cell < pgc->nr_of_cells; cell++) {
        if (pgc->cell_playback[cell].block_type) {
            path.reason = "RESCUE_ANGLE_UNSUPPORTED";
            return path;
        }
    }
    path.reason = NULL;
    return path;
}

static const char *verify_rescue_path(dvd_file_t *vobs, const title_info_t *info, struct title_path path) {
    if (path.reason) return path.reason;
    if (!path.vts->vtsi_mat || path.parts->nr_of_ptts != info->nr_of_ptts ||
        path.parts->ptt[0].pgn != 1 || path.pgc->program_map[0] != 1) return "RESCUE_NAVIGATION_UNREADABLE";

    if (!vobs) return "RESCUE_TITLE_VOBS_UNAVAILABLE";
    ssize_t blocks = DVDFileSize(vobs);
    const char *reason = blocks <= 0 ? "RESCUE_TITLE_VOBS_UNAVAILABLE" : NULL;
    unsigned char sector[2048];
    for (unsigned cell = 0; !reason && cell < path.pgc->nr_of_cells; cell++) {
        const cell_playback_t *playback = &path.pgc->cell_playback[cell];
        if (playback->first_sector > playback->last_sector || playback->last_sector >= (uint64_t)blocks ||
            path.pgc->cell_position[cell].vob_id_nr == 0 || path.pgc->cell_position[cell].cell_nr == 0)
            reason = "RESCUE_CELL_BOUNDS_UNPROVED";
        else if (DVDReadBlocks(vobs, (int)playback->first_sector, 1, sector) != 1 ||
            (playback->last_sector != playback->first_sector &&
             DVDReadBlocks(vobs, (int)playback->last_sector, 1, sector) != 1))
            reason = "RESCUE_CELL_BOUNDS_UNPROVED";
    }
    return reason;
}

static unsigned bcd(unsigned value) {
    return 10 * (value >> 4) + (value & 15);
}

static void print_stream_ids(struct title_path path) {
    const vtsi_mat_t *vtsi = path.vts->vtsi_mat;
    int comma = 0;
    for (unsigned slot = 0; slot < vtsi->nr_of_vts_audio_streams && slot < 8; slot++) {
        if (!(path.pgc->audio_control[slot] & 0x8000u)) continue;
        unsigned base;
        switch (vtsi->vts_audio_attr[slot].audio_format) {
            case 0: base = 0x80; break;
            case 2: case 3: base = 0xc0; break;
            case 4: base = 0xa0; break;
            case 6: base = 0x88; break;
            default: continue;
        }
        printf("%s%u", comma ? "," : "", base + slot);
        comma = 1;
    }
    printf("],\"subtitleStreamIds\":[");
    comma = 0;
    for (unsigned slot = 0; slot < vtsi->nr_of_vts_subp_streams && slot < 32; slot++) {
        if (!(path.pgc->subp_control[slot] & 0x80000000u)) continue;
        printf("%s%u", comma ? "," : "", 0x20 + slot);
        comma = 1;
    }
}

struct source_range { uint32_t start, count; };
struct vob_part { uint32_t offset, verified; };
struct vob_layout {
    uint32_t start;
    unsigned part_count;
    struct vob_part parts[9];
};
struct cell_source { uint32_t end; int complete; };
struct cell_mapping {
    uint32_t identity, first, last, last_vobu;
    struct cell_source source;
};
/* At most 99 titles with 255 cells apiece can be inspected. */
#define CELL_MAP_CACHE_SIZE 65536u
struct rescue_navigation {
    struct cell_mapping *cells;
    unsigned remaining_nav_packs;
};

/* The image backend in libdvdread addresses a title's concatenated VOBs
 * linearly from the first VOB. Check those addresses against the UDF block
 * map. A gap or fragmented allocation cannot establish linear coverage. */
static uint32_t verified_extent(udfread *udf, const char *name, uint32_t start,
                                uint32_t byte_count, uint32_t image_blocks) {
    if (!udf || !start || start >= image_blocks || byte_count % DVD_VIDEO_LB_LEN) return 0;
    UDFFILE *file = udfread_file_open(udf, name);
    if (!file) return 0;
    uint32_t blocks = byte_count / DVD_VIDEO_LB_LEN;
    uint32_t verified = 0;
    if (udfread_file_size(file) == byte_count) {
        while (verified < blocks && verified < image_blocks - start &&
               udfread_file_lba(file, verified) == start + verified) verified++;
    }
    udfread_file_close(file);
    return verified;
}

static struct vob_layout read_vob_layout(dvd_reader_t *dvd, udfread *udf, unsigned vts, uint32_t image_blocks) {
    struct vob_layout layout = {0};
    char name[32];
    uint32_t offset = 0;
    for (unsigned part = 1; part <= 9; part++) {
        snprintf(name, sizeof(name), "/VIDEO_TS/VTS_%02u_%u.VOB", vts, part);
        uint32_t bytes;
        uint32_t start = UDFFindFile(dvd, name, &bytes);
        if (!start) break;
        if (part == 1) layout.start = start;
        uint32_t verified = (uint64_t)layout.start + offset == start
            ? verified_extent(udf, name, start, bytes, image_blocks) : 0;
        layout.parts[layout.part_count++] = (struct vob_part){offset, verified};
        offset += bytes / DVD_VIDEO_LB_LEN;
    }
    return layout;
}

static void print_range(struct source_range range, unsigned *count) {
    printf("%s{\"startLba\":%u,\"sectorCount\":%u}", *count ? "," : "", range.start, range.count);
    (*count)++;
}

/* ifoOpen can fall back to the backup. Require the primary to pass the same
 * mandatory table reads before certifying complete navigation coverage. */
static int primary_ifo_proved(dvd_reader_t *dvd, unsigned vts, uint32_t blocks) {
    ifo_handle_t *ifo = vts ? ifoOpenVTSI(dvd, vts) : ifoOpenVMGI(dvd);
    if (!ifo) return 0;
    int proved = vts
        ? ifo->vtsi_mat && ifo->vtsi_mat->vtsi_last_sector < blocks &&
            ifoRead_VTS_PTT_SRPT(ifo) && ifoRead_PGCIT(ifo) &&
            ifoRead_TITLE_C_ADT(ifo) && ifoRead_TITLE_VOBU_ADMAP(ifo)
        : ifo->vmgi_mat && ifo->vmgi_mat->vmgi_last_sector < blocks &&
            ifoRead_FP_PGC(ifo) && ifoRead_TT_SRPT(ifo) && ifoRead_VTS_ATRT(ifo);
    ifoClose(ifo);
    return proved;
}

static int print_ifo_ranges(dvd_reader_t *dvd, udfread *udf,
                            unsigned vts, uint32_t image_blocks, unsigned *count) {
    char name[32];
    if (vts) snprintf(name, sizeof(name), "/VIDEO_TS/VTS_%02u_0.IFO", vts);
    else strcpy(name, "/VIDEO_TS/VIDEO_TS.IFO");
    uint32_t bytes;
    uint32_t start = UDFFindFile(dvd, name, &bytes);
    uint32_t blocks = verified_extent(udf, name, start, bytes, image_blocks);
    if (blocks) print_range((struct source_range){start, blocks}, count);
    if (start && primary_ifo_proved(dvd, vts, bytes / DVD_VIDEO_LB_LEN))
        return blocks && blocks == bytes / DVD_VIDEO_LB_LEN;
    strcpy(name + strlen(name) - 3, "BUP");
    start = UDFFindFile(dvd, name, &bytes);
    blocks = verified_extent(udf, name, start, bytes, image_blocks);
    if (blocks) print_range((struct source_range){start, blocks}, count);
    return 0;
}

static unsigned chapter_first_cell(struct title_path path, unsigned chapter) {
    return chapter == path.parts->nr_of_ptts ? path.pgc->nr_of_cells
        : path.pgc->program_map[path.parts->ptt[chapter].pgn - 1] - 1;
}

static int has_vobu_address(uint32_t address) {
    return (address & 0x80000000u) && (address & 0x3fffffffu) != SRI_END_OF_CELL;
}

/* A cell's IFO span is a candidate map. HandBrake uses the NAV pack's
 * addresses and payload length, so require a bounded, contiguous VOBU walk
 * with the same cell identity before certifying the map. */
static struct cell_source verify_cell_navigation(dvd_file_t *vobs, const cell_playback_t *cell,
                                                 const cell_position_t *position, uint32_t mapped_end,
                                                 unsigned *remaining_nav_packs) {
    unsigned char sector[DVD_VIDEO_LB_LEN];
    uint32_t lba = cell->first_sector;
    struct cell_source known = {lba, 0};
    while (lba < mapped_end && *remaining_nav_packs) {
        (*remaining_nav_packs)--;
        // The IFO or preceding verified NAV pack identifies this NAV sector
        // even if its bytes cannot establish the rest of the cell.
        known.end = lba + 1;
        if (DVDReadBlocks(vobs, (int)lba, 1, sector) != 1 ||
            memcmp(sector, "\x00\x00\x01\xba", 4) ||
            memcmp(sector + 38, "\x00\x00\x01\xbf\x03\xd4\x00", 7) ||
            memcmp(sector + 1024, "\x00\x00\x01\xbf\x03\xfa\x01", 7)) return known;
        dsi_t dsi;
        navRead_DSI(&dsi, sector + DSI_START_BYTE);
        if (dsi.dsi_gi.nv_pck_lbn != lba || dsi.dsi_gi.vobu_ea > cell->last_sector - lba ||
            dsi.dsi_gi.vobu_ea >= 1024 || dsi.dsi_gi.vobu_vob_idn != position->vob_id_nr ||
            dsi.dsi_gi.vobu_c_idn != position->cell_nr ||
            has_vobu_address(dsi.vobu_sri.prev_vobu) != (lba != cell->first_sector)) return known;
        uint32_t end = lba + dsi.dsi_gi.vobu_ea;
        known.end = end < mapped_end ? end + 1 : mapped_end;
        if (end >= mapped_end) return known;
        uint32_t next = dsi.vobu_sri.next_vobu;
        if (end == cell->last_sector) {
            known.complete = lba == cell->last_vobu_start_sector && !has_vobu_address(next) &&
                (dsi.dsi_gi.vobu_ea || !has_vobu_address(dsi.vobu_sri.next_video));
            return known;
        }
        // HandBrake advances to the next cell when the primary pointer is
        // absent or terminal. A fallback pointer cannot extend that cell.
        if (!has_vobu_address(next)) return known;
        if (next & 0x40000000u) next = dsi.vobu_sri.next_video;
        if (!has_vobu_address(next) || !dsi.dsi_gi.vobu_ea || (next & 0x3fffffffu) != end - lba + 1) return known;
        lba = end + 1;
    }
    return known;
}

static uint32_t mapped_cell_end(const struct vob_layout *layout, const cell_playback_t *cell) {
    uint32_t end = cell->first_sector;
    for (unsigned index = 0; index < layout->part_count; index++) {
        struct vob_part part = layout->parts[index];
        if (part.offset > end) break;
        uint32_t part_end = part.offset + part.verified;
        if (part_end > end) end = part_end;
    }
    return end <= cell->last_sector ? end : cell->last_sector + 1;
}

static struct cell_source map_cell(dvd_file_t *vobs, unsigned vts, const struct vob_layout *layout,
                                   const cell_playback_t *cell, const cell_position_t *position,
                                   struct rescue_navigation *navigation) {
    uint32_t first = cell->first_sector, last = cell->last_sector, last_vobu = cell->last_vobu_start_sector;
    uint32_t end = mapped_cell_end(layout, cell);
    if (cell->interleaved) return (struct cell_source){end > first ? first + 1 : first, 0};
    if (!navigation->cells) return verify_cell_navigation(vobs, cell, position, end, &navigation->remaining_nav_packs);
    uint32_t identity = (vts << 24) | ((uint32_t)position->vob_id_nr << 8) | position->cell_nr;
    uint32_t hash = (first * 31u + last) * 31u + last_vobu;
    hash = (hash * 31u + identity) * 2654435761u;
    unsigned slot = hash >> 16;
    while (navigation->cells[slot].identity) {
        const struct cell_mapping *cached = &navigation->cells[slot];
        if (cached->identity == identity && cached->first == first && cached->last == last && cached->last_vobu == last_vobu)
            return cached->source;
        slot = (slot + 1) % CELL_MAP_CACHE_SIZE;
    }
    struct cell_source source = verify_cell_navigation(vobs, cell, position, end, &navigation->remaining_nav_packs);
    navigation->cells[slot] = (struct cell_mapping){identity, first, last, last_vobu, source};
    return source;
}

static void print_source_map(dvd_reader_t *dvd, udfread *udf, dvd_file_t *vobs, struct title_path path,
                             unsigned vts, const struct vob_layout *layout, uint32_t image_blocks,
                             struct rescue_navigation *navigation) {
    printf(",\"sourceMap\":{\"navigation\":{\"ranges\":[");
    unsigned count = 0;
    int manager_complete = print_ifo_ranges(dvd, udf, 0, image_blocks, &count);
    int title_set_complete = print_ifo_ranges(dvd, udf, vts, image_blocks, &count);
    printf("],\"complete\":%s},\"chapters\":[", manager_complete && title_set_complete ? "true" : "false");
    for (unsigned chapter = 0; chapter < path.parts->nr_of_ptts; chapter++) {
        printf("%s{\"ranges\":[", chapter ? "," : "");
        count = 0;
        int complete = 1;
        for (unsigned cell = chapter_first_cell(path, chapter); cell < chapter_first_cell(path, chapter + 1); cell++) {
            const cell_playback_t *playback = &path.pgc->cell_playback[cell];
            uint32_t first = playback->first_sector;
            struct cell_source known = map_cell(vobs, vts, layout, playback, &path.pgc->cell_position[cell], navigation);
            if (known.end > first) print_range((struct source_range){layout->start + first, known.end - first}, &count);
            if (!known.complete) complete = 0;
        }
        printf("],\"complete\":%s}", complete && count ? "true" : "false");
    }
    printf("]}");
}

static int inspect_rescue(void) {
    /* The parent passes the already opened, hashed ISO as descriptor 3. */
    const char *image = "/proc/self/fd/3";
    dvd_reader_t *dvd = DVDOpen(image);
    udfread *udf = udfread_init();
    if (udf && udfread_open(udf, image) < 0) {
        udfread_close(udf);
        udf = NULL;
    }
    struct stat extent;
    uint32_t image_blocks = 0;
    if (fstat(3, &extent) == 0 && extent.st_size > 0 && extent.st_size / DVD_VIDEO_LB_LEN <= UINT32_MAX)
        image_blocks = extent.st_size / DVD_VIDEO_LB_LEN;
    struct vob_layout layouts[100] = {{0}};
    int layout_read[100] = {0};
    struct rescue_navigation navigation = {calloc(CELL_MAP_CACHE_SIZE, sizeof(struct cell_mapping)), 250000};
    ifo_handle_t *manager = dvd ? ifoOpen(dvd, 0) : NULL;
    tt_srpt_t *titles = manager ? manager->tt_srpt : NULL;
    if (!titles || !titles->title || !titles->nr_of_srpts || titles->nr_of_srpts > 99) {
        puts("\nSAVED_DVD_RESCUE {\"paths\":[],\"reason\":\"RESCUE_TITLE_TABLE_UNREADABLE\"}");
    } else {
        /* libdvdread can print diagnostics to stdout while opening titles.
         * Emit separate records so those diagnostics cannot corrupt the JSON. */
        printf("\nSAVED_DVD_RESCUE_TITLES %u\n", titles->nr_of_srpts);
        for (unsigned index = 0; index < titles->nr_of_srpts; index++) {
            const title_info_t *info = &titles->title[index];
            struct title_path path = inspect_path(dvd, info);
            dvd_file_t *vobs = path.reason ? NULL : DVDOpenFile(dvd, info->title_set_nr, DVD_READ_TITLE_VOBS);
            const char *reason = verify_rescue_path(vobs, info, path);
            if (reason) {
                printf("\nSAVED_DVD_RESCUE_PATH {\"titleNumber\":%u,\"reason\":\"%s\"}\n", index + 1, reason);
            } else {
                dvd_time_t time = path.pgc->playback_time;
                unsigned seconds = bcd(time.hour) * 3600 + bcd(time.minute) * 60 + bcd(time.second);
                printf("\nSAVED_DVD_RESCUE_PATH {\"titleNumber\":%u,\"chapterEnd\":%u,\"durationSeconds\":%u,"
                    "\"navigation\":{\"videoTitleSetNumber\":%u,\"titleSetTitleNumber\":%u,\"programChainNumber\":%u},\"audioStreamIds\":[",
                    index + 1, path.parts->nr_of_ptts, seconds, info->title_set_nr, info->vts_ttn, path.pgcn);
                print_stream_ids(path);
                printf("]");
                unsigned vts = info->title_set_nr;
                if (!layout_read[vts]) {
                    layouts[vts] = read_vob_layout(dvd, udf, vts, image_blocks);
                    layout_read[vts] = 1;
                }
                print_source_map(dvd, udf, vobs, path, vts, &layouts[vts], image_blocks, &navigation);
                puts("}");
            }
            if (vobs) DVDCloseFile(vobs);
            if (path.vts) ifoClose(path.vts);
        }
    }
    if (manager) ifoClose(manager);
    if (dvd) DVDClose(dvd);
    if (udf) udfread_close(udf);
    free(navigation.cells);
    return ferror(stdout) ? EXIT_FAILURE : EXIT_SUCCESS;
}

int main(int argc, char **argv) {
    if (argc == 2 && strcmp(argv[1], "--inspect-rescue") == 0) return inspect_rescue();
    if (argc != 7) return EXIT_FAILURE;
    unsigned title = parse(argv[2]), angle = parse(argv[3]);
    unsigned chapter_start = parse(argv[4]), chapter_end = parse(argv[5]);
    /* argv[6] is an execution-specific marker used to prove reader quiescence. */
    if (angle != 1 || chapter_start > chapter_end) return EXIT_FAILURE;
    dvd_reader_t *dvd = DVDOpen(argv[1]);
    if (!dvd) return EXIT_FAILURE;
    ifo_handle_t *manager = ifoOpen(dvd, 0), *vts = NULL;
    int result = EXIT_FAILURE;
    if (!manager || !manager->tt_srpt || !manager->tt_srpt->title || title > manager->tt_srpt->nr_of_srpts) goto done;
    title_info_t *info = &manager->tt_srpt->title[title - 1];
    struct title_path path = inspect_path(dvd, info);
    vts = path.vts;
    if (path.reason || chapter_end > path.parts->nr_of_ptts) goto done;
    unsigned pgcn = path.pgcn;
    ttu_t *parts = path.parts;
    pgc_t *pgc = path.pgc;
    unsigned first_program = parts->ptt[chapter_start - 1].pgn;
    unsigned last_program = chapter_end == parts->nr_of_ptts ? pgc->nr_of_programs : parts->ptt[chapter_end].pgn - 1;
    if (first_program > last_program) goto done;
    if (!vts->vtsi_mat || vts->vtsi_mat->nr_of_vts_audio_streams > 8 || vts->vtsi_mat->nr_of_vts_subp_streams > 32) goto done;
    struct audio_mapping audio[8];
    struct subtitle_mapping subtitles[32];
    unsigned audio_count = 0, subtitle_count = 0;
    for (unsigned slot = 0; slot < vts->vtsi_mat->nr_of_vts_audio_streams; slot++) {
        unsigned control = pgc->audio_control[slot];
        if (!(control & 0x8000)) continue;
        unsigned position = (control >> 8) & 0x7f, base;
        const char *codec;
        switch (vts->vtsi_mat->vts_audio_attr[slot].audio_format) {
            case 0: base = 0x80; codec = "ac3"; break;
            case 2: case 3: base = 0xc0; codec = "mpeg"; break;
            case 4: base = 0xa0; codec = "lpcm"; break;
            case 6: base = 0x88; codec = "dts"; break;
            default: continue;
        }
        if (position > 7) goto done;
        unsigned duplicate = 0;
        for (unsigned j = 0; j < audio_count; j++) if (audio[j].physical == base + position) duplicate = 1;
        if (duplicate) continue;
        audio[audio_count++] = (struct audio_mapping){base + slot, base + position,
            vts->vtsi_mat->vts_audio_attr[slot].channels + 1, codec};
    }
    unsigned aspect = vts->vtsi_mat->vts_video_attr.display_aspect_ratio;
    if (aspect != 0 && aspect != 3) goto done;
    for (unsigned slot = 0; slot < vts->vtsi_mat->nr_of_vts_subp_streams; slot++) {
        uint32_t control = pgc->subp_control[slot];
        if (!(control & 0x80000000u)) continue;
        if (aspect == 0) add_subtitle(subtitles, &subtitle_count, 0x20 + slot, 0x20 + ((control >> 24) & 31), "4By3");
        else {
            add_subtitle(subtitles, &subtitle_count, 0x20 + slot, 0x20 + ((control >> 16) & 31), "Wide");
            unsigned permitted = vts->vtsi_mat->vts_video_attr.permitted_df;
            if (!(permitted & 1)) add_subtitle(subtitles, &subtitle_count, 0x20 + slot, 0x20 + ((control >> 8) & 31), "Letterbox");
            if (!(permitted & 2)) add_subtitle(subtitles, &subtitle_count, 0x20 + slot, 0x20 + (control & 31), "PanScan");
        }
    }
    printf("{\"navigation\":{\"videoTitleSetNumber\":%u,\"titleSetTitleNumber\":%u,\"programChainNumber\":%u},\"selectedPath\":[", info->title_set_nr, info->vts_ttn, pgcn);
    int comma = 0;
    for (unsigned program = first_program; program <= last_program; program++) {
        unsigned start = pgc->program_map[program - 1];
        unsigned end = program == pgc->nr_of_programs ? pgc->nr_of_cells + 1 : pgc->program_map[program];
        for (unsigned cell = start; cell < end; cell++) {
            printf("%s{\"programNumber\":%u,\"cellNumber\":%u,\"vobId\":%u,\"cellId\":%u}", comma ? "," : "", program, cell, pgc->cell_position[cell - 1].vob_id_nr, pgc->cell_position[cell - 1].cell_nr);
            comma = 1;
        }
    }
    printf("],\"audio\":[");
    for (unsigned i = 0; i < audio_count; i++) printf("%s{\"sourceId\":%u,\"physicalId\":%u,\"codec\":\"%s\",\"channels\":%u}", i ? "," : "", audio[i].source, audio[i].physical, audio[i].codec, audio[i].channels);
    printf("],\"subtitles\":[");
    for (unsigned i = 0; i < subtitle_count; i++) printf("%s{\"sourceId\":%u,\"physicalId\":%u,\"style\":\"%s\"}", i ? "," : "", subtitles[i].source, subtitles[i].physical, subtitles[i].style);
    puts("]}");
    result = ferror(stdout) ? EXIT_FAILURE : EXIT_SUCCESS;
done:
    if (vts) ifoClose(vts);
    if (manager) ifoClose(manager);
    DVDClose(dvd);
    return result;
}
