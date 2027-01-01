import { describe, expect, it } from 'vitest';
import { hlsIsFmp4, parseHls, parseHlsMediaPlaylist, parseMpd } from '../src/core/manifest';

const BASE = 'https://cdn.example.com/hls/master.m3u8';

describe('HLS master playlist', () => {
  const master = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2"
720/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"
1080/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=12000000,RESOLUTION=3840x2160,CODECS="hvc1.2.4.L153.B0,mp4a.40.2"
2160/index.m3u8
`;

  it('parses variants, resolution and resolved URLs', () => {
    const parsed = parseHls(master, BASE);
    expect(parsed.isMaster).toBe(true);
    expect(parsed.variants).toHaveLength(3);
    const urls = parsed.variants?.map((v) => v.url) ?? [];
    expect(urls).toContain('https://cdn.example.com/hls/1080/index.m3u8');
    expect(urls).toContain('https://cdn.example.com/hls/2160/index.m3u8');
    const v1080 = parsed.variants?.find((v) => v.height === 1080);
    expect(v1080?.width).toBe(1920);
    expect(v1080?.bandwidth).toBe(6000000);
    expect(parsed.drmSignals).toEqual([]);
    expect(parsed.audioRenditions?.[0].uri).toBe('https://cdn.example.com/hls/audio/en.m3u8');
  });

  it('flags SESSION-KEY and SAMPLE-AES as DRM', () => {
    const withSessionKey = `#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=AES-128,URI="key.bin"\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nlow/index.m3u8\n`;
    expect(parseHls(withSessionKey, BASE).drmSignals).toContain('session-key');
    const sampleAes = `#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://k"\n#EXTINF:4,\nseg.ts\n#EXT-X-ENDLIST\n`;
    expect(parseHls(sampleAes, BASE).media?.drmSignals).toContain('sample-aes');
  });
});

describe('HLS media playlist', () => {
  const media = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:4
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x00000000000000000000000000000001
#EXTINF:4.0,
seg0.ts
#EXTINF:4.0,
seg1.ts
#EXT-X-ENDLIST
`;

  it('parses segments, duration, AES-128 key and VOD end list', () => {
    const parsed = parseHls(media, BASE);
    expect(parsed.isMaster).toBe(false);
    const m = parsed.media!;
    expect(m.segments).toHaveLength(2);
    expect(m.segments[0].url).toBe('https://cdn.example.com/hls/seg0.ts');
    expect(m.segments[0].duration).toBe(4);
    expect(m.durationSec).toBe(8);
    expect(m.live).toBe(false);
    expect(m.endList).toBe(true);
    expect(m.segments[0].key?.method).toBe('AES-128');
    expect(m.segments[0].key?.uri).toBe('https://cdn.example.com/hls/key.bin');
    expect(m.segments[0].key?.iv).toBe('0x00000000000000000000000000000001');
    expect(m.drmSignals).toEqual([]);
  });

  it('detects live playlists without ENDLIST (and PLAYLIST-TYPE VOD override)', () => {
    const liveText = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg0.ts\n';
    expect(parseHls(liveText, BASE).media?.live).toBe(true);
    const vod = '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:4,\nseg0.ts\n';
    expect(parseHls(vod, BASE).media?.live).toBe(false);
  });

  it('parses fMP4 maps and preserves inherited DRM signals', () => {
    const fmp4 = `#EXTM3U
#EXT-X-MAP:URI="init.mp4"
#EXT-X-KEY:METHOD=AES-128,URI="key.bin"
#EXTINF:3,
seg0.m4s
#EXT-X-ENDLIST
`;
    const m = parseHlsMediaPlaylist(fmp4, BASE, ['widevine']);
    expect(hlsIsFmp4(m.mapUrl)).toBe(true);
    expect(m.mapUrl).toBe('https://cdn.example.com/hls/init.mp4');
    expect(m.segments[0].mapUrl).toBe('https://cdn.example.com/hls/init.mp4');
    expect(m.drmSignals).toContain('widevine');
    expect(hlsIsFmp4(undefined)).toBe(false);
  });
});

describe('DASH MPD inspection', () => {
  it('detects ContentProtection DRM and dynamic (live) manifests', () => {
    const drmMpd = `<MPD type="static">
      <Period><AdaptationSet mimeType="video/mp4" codecs="avc1.640028">
        <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"/>
        <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
        <Representation id="1" bandwidth="5000000" codecs="avc1.640028"/>
      </AdaptationSet></Period></MPD>`;
    const info = parseMpd(drmMpd);
    expect(info.drmSignals).toContain('content-protection');
    expect(info.drmSignals).toContain('widevine');
    expect(info.live).toBe(false);
    expect(info.type).toBe('static');
    expect(info.videoCodecs).toContain('avc1.640028');
  });

  it('accepts unencrypted static MPD and flags dynamic as live', () => {
    const mpd = `<MPD type="dynamic"><Period><AdaptationSet mimeType="video/mp4" codecs="avc1.64001f"><Representation id="1" bandwidth="1000"/></AdaptationSet></Period></MPD>`;
    const info = parseMpd(mpd);
    expect(info.drmSignals).toEqual([]);
    expect(info.live).toBe(true);
  });
});
