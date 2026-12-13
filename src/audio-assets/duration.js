import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { canonicalAudioMime } from './validation.js';

const MAX_DURATION_SECONDS = 7 * 86400;
const MPEG1_L3_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MPEG2_L3_BITRATES = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const MPEG1_L2_BITRATES = [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0];
const MPEG1_L1_BITRATES = [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 0];
const MPEG2_L1_BITRATES = [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, 0];
const MPEG_SAMPLE_RATES = {
    3: [44100, 48000, 32000],
    2: [22050, 24000, 16000],
    0: [11025, 12000, 8000],
};

function validSeconds(value) {
    if (!Number.isFinite(value) || value <= 0 || value > MAX_DURATION_SECONDS) return null;
    return Math.round(value * 100) / 100;
}

async function readSlice(handle, position, length) {
    if (length <= 0) return Buffer.alloc(0);
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, position);
    return buf.subarray(0, bytesRead);
}

async function parseWav(handle, fileSize) {
    const buf = await readSlice(handle, 0, Math.min(fileSize, 65536));
    if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
    let offset = 12;
    let byteRate = 0;
    let dataSize = 0;
    while (offset + 8 <= buf.length) {
        const id = buf.toString('ascii', offset, offset + 4);
        const size = buf.readUInt32LE(offset + 4);
        const body = offset + 8;
        if (id === 'fmt ' && body + 12 <= buf.length) byteRate = buf.readUInt32LE(body + 8);
        else if (id === 'data') { dataSize = size; break; }
        offset = body + size + (size & 1);
    }
    if (!byteRate || !dataSize) return null;
    return validSeconds(dataSize / byteRate);
}

async function parseMp4(handle, fileSize) {
    let pos = 0;
    for (let step = 0; step < 64 && pos + 8 <= fileSize; step++) {
        const hdr = await readSlice(handle, pos, Math.min(16, fileSize - pos));
        if (hdr.length < 8) return null;
        let size = hdr.readUInt32BE(0);
        const type = hdr.toString('ascii', 4, 8);
        let headerSize = 8;
        if (size === 1) {
            if (hdr.length < 16) return null;
            size = Number(hdr.readBigUInt64BE(8));
            headerSize = 16;
        } else if (size === 0) {
            size = fileSize - pos;
        }
        if (!Number.isSafeInteger(size) || size < headerSize || pos + size > fileSize) return null;
        if (type === 'moov') {
            const moovBytes = await readSlice(handle, pos + headerSize, Math.min(size - headerSize, 262144));
            let inner = 0;
            while (inner + 8 <= moovBytes.length) {
                let childSize = moovBytes.readUInt32BE(inner);
                const childType = moovBytes.toString('ascii', inner + 4, inner + 8);
                let childHeader = 8;
                if (childSize === 1 && inner + 16 <= moovBytes.length) {
                    childSize = Number(moovBytes.readBigUInt64BE(inner + 8));
                    childHeader = 16;
                } else if (childSize === 0) {
                    childSize = moovBytes.length - inner;
                }
                if (childSize < childHeader || inner + childSize > moovBytes.length) break;
                if (childType === 'mvhd') {
                    const body = inner + childHeader;
                    const version = moovBytes[body];
                    if (version === 0 && body + 20 <= moovBytes.length) {
                        const timescale = moovBytes.readUInt32BE(body + 12);
                        const duration = moovBytes.readUInt32BE(body + 16);
                        return timescale ? validSeconds(duration / timescale) : null;
                    }
                    if (version === 1 && body + 32 <= moovBytes.length) {
                        const timescale = moovBytes.readUInt32BE(body + 20);
                        const duration = Number(moovBytes.readBigUInt64BE(body + 24));
                        return timescale ? validSeconds(duration / timescale) : null;
                    }
                    return null;
                }
                inner += childSize;
            }
            return null;
        }
        pos += size;
    }
    return null;
}

function readEbmlVint(buf, offset, maskMarker = true) {
    if (offset >= buf.length) return null;
    const first = buf[offset];
    if (!first) return null;
    let length = 1;
    let mask = 0x80;
    while (length <= 8 && !(first & mask)) {
        mask >>= 1;
        length++;
    }
    if (length > 8 || offset + length > buf.length) return null;
    let value = maskMarker ? (first & (mask - 1)) : first;
    for (let i = 1; i < length; i++) value = value * 256 + buf[offset + i];
    return { value, length };
}

async function parseWebm(handle, fileSize) {
    const buf = await readSlice(handle, 0, Math.min(fileSize, 65536));
    if (buf.length < 16 || !buf.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return null;
    const infoIdx = buf.indexOf(Buffer.from([0x15, 0x49, 0xa9, 0x66]));
    if (infoIdx < 0 || infoIdx + 5 >= buf.length) return null;
    const sizeInfo = readEbmlVint(buf, infoIdx + 4, true);
    if (!sizeInfo) return null;
    let offset = infoIdx + 4 + sizeInfo.length;
    const end = Math.min(buf.length, offset + sizeInfo.value);
    let scale = 1000000;
    let duration = null;
    while (offset < end) {
        const id = readEbmlVint(buf, offset, false);
        if (!id) break;
        offset += id.length;
        const size = readEbmlVint(buf, offset, true);
        if (!size) break;
        offset += size.length;
        if (offset + size.value > end) break;
        if (id.value === 0x2ad7b1 && size.value >= 1 && size.value <= 8) {
            let v = 0;
            for (let i = 0; i < size.value; i++) v = v * 256 + buf[offset + i];
            if (v > 0) scale = v;
        } else if (id.value === 0x4489) {
            if (size.value === 4) duration = buf.readFloatBE(offset);
            else if (size.value === 8) duration = buf.readDoubleBE(offset);
        }
        offset += size.value;
    }
    if (duration === null) return null;
    return validSeconds((duration * scale) / 1e9);
}

async function parseOgg(handle, fileSize) {
    const head = await readSlice(handle, 0, Math.min(fileSize, 4096));
    if (head.length < 27 || head.toString('ascii', 0, 4) !== 'OggS') return null;
    let sampleRate = 0;
    let preSkip = 0;
    const opusIdx = head.indexOf(Buffer.from('OpusHead'));
    if (opusIdx >= 0 && opusIdx + 12 <= head.length) {
        sampleRate = 48000;
        preSkip = head.readUInt16LE(opusIdx + 10);
    } else {
        const vorbisIdx = head.indexOf(Buffer.from([0x01, 0x76, 0x6f, 0x72, 0x62, 0x69, 0x73]));
        if (vorbisIdx >= 0 && vorbisIdx + 16 <= head.length) {
            sampleRate = head.readUInt32LE(vorbisIdx + 12);
        }
    }
    if (!sampleRate) return null;
    const tailLen = Math.min(fileSize, 65536);
    const tail = await readSlice(handle, fileSize - tailLen, tailLen);
    let idx = tail.lastIndexOf(Buffer.from('OggS'));
    while (idx >= 0) {
        if (idx + 14 <= tail.length && tail[idx + 4] === 0) {
            const granule = tail.readBigUInt64LE(idx + 6);
            if (granule !== 0xffffffffffffffffn && granule > BigInt(preSkip)) {
                return validSeconds(Number(granule - BigInt(preSkip)) / sampleRate);
            }
        }
        idx = idx > 0 ? tail.lastIndexOf(Buffer.from('OggS'), idx - 1) : -1;
    }
    return null;
}

async function parseMp3(handle, fileSize) {
    const first = await readSlice(handle, 0, Math.min(fileSize, 10));
    let start = 0;
    if (first.length === 10 && first.toString('ascii', 0, 3) === 'ID3') {
        const tagSize = ((first[6] & 0x7f) << 21) | ((first[7] & 0x7f) << 14) | ((first[8] & 0x7f) << 7) | (first[9] & 0x7f);
        const hasFooter = (first[5] & 0x10) !== 0;
        start = 10 + tagSize + (hasFooter ? 10 : 0);
    }
    if (start >= fileSize) return null;
    const buf = await readSlice(handle, start, Math.min(fileSize - start, 8192));
    for (let i = 0; i + 4 <= buf.length; i++) {
        if (buf[i] !== 0xff || (buf[i + 1] & 0xe0) !== 0xe0) continue;
        const versionId = (buf[i + 1] >> 3) & 3;
        const layerId = (buf[i + 1] >> 1) & 3;
        const bitrateIdx = (buf[i + 2] >> 4) & 0x0f;
        const sampleIdx = (buf[i + 2] >> 2) & 3;
        if (versionId === 1 || layerId === 0 || bitrateIdx === 0 || bitrateIdx === 15 || sampleIdx === 3) continue;
        const sampleRate = MPEG_SAMPLE_RATES[versionId]?.[sampleIdx];
        if (!sampleRate) continue;
        const bitrateKbps = versionId === 3
            ? (layerId === 3 ? MPEG1_L1_BITRATES[bitrateIdx] : layerId === 2 ? MPEG1_L2_BITRATES[bitrateIdx] : MPEG1_L3_BITRATES[bitrateIdx])
            : (layerId === 3 ? MPEG2_L1_BITRATES[bitrateIdx] : MPEG2_L3_BITRATES[bitrateIdx]);
        if (!bitrateKbps) continue;
        const samplesPerFrame = layerId === 3 ? 384 : (layerId === 2 || versionId === 3 ? 1152 : 576);
        const channelMode = (buf[i + 3] >> 6) & 3;
        const sideInfo = versionId === 3 ? (channelMode === 3 ? 17 : 32) : (channelMode === 3 ? 9 : 17);
        const xingPos = i + 4 + sideInfo;
        if (xingPos + 12 <= buf.length) {
            const tag = buf.toString('ascii', xingPos, xingPos + 4);
            if ((tag === 'Xing' || tag === 'Info') && (buf.readUInt32BE(xingPos + 4) & 1)) {
                const frames = buf.readUInt32BE(xingPos + 8);
                if (frames > 0) return validSeconds((frames * samplesPerFrame) / sampleRate);
            }
        }
        const vbriPos = i + 36;
        if (vbriPos + 18 <= buf.length && buf.toString('ascii', vbriPos, vbriPos + 4) === 'VBRI') {
            const frames = buf.readUInt32BE(vbriPos + 14);
            if (frames > 0) return validSeconds((frames * samplesPerFrame) / sampleRate);
        }
        const audioBytes = Math.max(0, fileSize - (start + i));
        return validSeconds((audioBytes * 8) / (bitrateKbps * 1000));
    }
    return null;
}

export async function readAudioDurationSeconds(filePath, mime, byteSize) {
    const canonical = canonicalAudioMime(mime);
    if (!Number.isSafeInteger(byteSize) || byteSize < 16) return null;
    if (!['audio/wav', 'audio/mp4', 'audio/webm', 'audio/ogg', 'audio/mpeg'].includes(canonical)) return null;
    let handle;
    try {
        handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
        if (canonical === 'audio/wav') return await parseWav(handle, byteSize);
        if (canonical === 'audio/mp4') return await parseMp4(handle, byteSize);
        if (canonical === 'audio/webm') return await parseWebm(handle, byteSize);
        if (canonical === 'audio/ogg') return await parseOgg(handle, byteSize);
        if (canonical === 'audio/mpeg') return await parseMp3(handle, byteSize);
        return null;
    } catch {
        return null;
    } finally {
        await handle?.close();
    }
}
