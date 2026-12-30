//! 100% offline native desktop speech-to-text subsystem.
//!
//! Security & privacy invariants:
//! - Audio NEVER leaves the device: transcription runs strictly in an isolated
//!   local subprocess (`whisper-cli` with a SHA-256-verified on-device GGUF/GGML
//!   model, or Windows' built-in offline `System.Speech.Recognition` engine).
//!   There is zero cloud speech API fallback.
//! - Input audio is strictly validated as 16 kHz mono 16-bit PCM WAV with hard
//!   decoded-size (`MAX_OFFLINE_AUDIO_BYTES`, 8 MiB) and duration
//!   (`MAX_OFFLINE_AUDIO_DURATION_MS`, 120 s) bounds before writing any temp file.
//! - Temporary WAV files use CSPRNG names, `create_new(true)`, mode `0600` on
//!   Unix, and an unconditional RAII `Drop` guard so no audio lingers on disk.
//! - Model downloads (`prepare_offline_speech_model`) require HTTPS on every
//!   redirect hop, cap total download bytes, stream-verify the pinned FIPS 180-4
//!   SHA-256 digest into a `.part` file, and atomically rename only on exact
//!   hash match.
//! - Every Tauri command enforces `assert_authorized_caller` (main window +
//!   configured hub origin).

use std::fs::OpenOptions;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(windows)]
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, WebviewWindow};
use url::Url;

use crate::local_agent::{assert_authorized_caller, encode_hex};
#[cfg(windows)]
use crate::local_agent::CREATE_NO_WINDOW;

/// Maximum decoded WAV payload size accepted from the webview (8 MiB).
pub const MAX_OFFLINE_AUDIO_BYTES: usize = 8 * 1024 * 1024;
/// Maximum audio duration accepted for a single offline dictation clip (120 s).
pub const MAX_OFFLINE_AUDIO_DURATION_MS: u64 = 120_000;
/// Minimum PCM data bytes required (20 ms at 16 kHz mono 16-bit = 640 bytes).
pub const MIN_OFFLINE_AUDIO_DATA_BYTES: usize = 640;
/// Maximum stdout/stderr bytes buffered from an isolated STT subprocess.
const MAX_SUBPROCESS_OUTPUT_BYTES: usize = 256 * 1024;
/// Maximum wall-clock time allowed for one offline transcription subprocess.
const TRANSCRIBE_SUBPROCESS_TIMEOUT: Duration = Duration::from_secs(60);
/// Default pinned Whisper English quantized model (~57 MiB).
pub const DEFAULT_WHISPER_MODEL_NAME: &str = "ggml-base.en-q5_1.bin";
pub const DEFAULT_WHISPER_MODEL_URL: &str =
    "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en-q5_1.bin";
/// Official Git-LFS SHA-256 digest for `ggerganov/whisper.cpp/ggml-base.en-q5_1.bin`.
pub const DEFAULT_WHISPER_MODEL_SHA256: &str =
    "4baf70dd0d7c4247ba2b81fafd9c01005ac77c2f9ef064e00dcf195d0e2fdd2f";
/// Hard upper bound on model download size (128 MiB).
pub const DEFAULT_WHISPER_MODEL_MAX_BYTES: u64 = 128 * 1024 * 1024;

static MODEL_DOWNLOADING: AtomicBool = AtomicBool::new(false);
static TRANSCRIPTION_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

struct AtomicFlagGuard(&'static AtomicBool);

impl AtomicFlagGuard {
    fn acquire(flag: &'static AtomicBool) -> Option<Self> {
        flag.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| Self(flag))
    }
}

impl Drop for AtomicFlagGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// Offline speech engine readiness reported to the web SPA.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OfflineSpeechStatus {
    pub available: bool,
    pub engine: String,
    pub model_installed: bool,
    pub model_name: Option<String>,
    pub downloading: bool,
    pub detail: Option<String>,
}

/// Result returned by `transcribe_offline_audio`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OfflineTranscriptionResult {
    pub text: String,
    pub engine: String,
    pub duration_ms: u64,
}

/// Validated metadata for a 16 kHz mono 16-bit PCM WAV buffer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ValidatedWav {
    pub data_bytes: usize,
    pub duration_ms: u64,
}

/// Pure-Rust FIPS 180-4 streaming SHA-256 implementation (zero external crates,
/// zero unsafe, safe across macOS / Linux / Windows x64 / Windows ARM64).
pub struct Sha256 {
    state: [u32; 8],
    buffer: [u8; 64],
    buf_len: usize,
    total_bytes: u64,
}

impl Sha256 {
    const INIT: [u32; 8] = [
        0x6a09_e667,
        0xbb67_ae85,
        0x3c6e_f372,
        0xa54f_f53a,
        0x510e_527f,
        0x9b05_688c,
        0x1f83_d9ab,
        0x5be0_cd19,
    ];

    const K: [u32; 64] = [
        0x428a_2f98, 0x7137_4491, 0xb5c0_fbcf, 0xe9b5_dba5, 0x3956_c25b, 0x59f1_11f1, 0x923f_82a4,
        0xab1c_5ed5, 0xd807_aa98, 0x1283_5b01, 0x2431_85be, 0x550c_7dc3, 0x72be_5d74, 0x80de_b1fe,
        0x9bdc_06a7, 0xc19b_f174, 0xe49b_69c1, 0xefbe_4786, 0x0fc1_9dc6, 0x240c_a1cc, 0x2de9_2c6f,
        0x4a74_84aa, 0x5cb0_a9dc, 0x76f9_88da, 0x983e_5152, 0xa831_c66d, 0xb003_27c8, 0xbf59_7fc7,
        0xc6e0_0bf3, 0xd5a7_9147, 0x06ca_6351, 0x1429_2967, 0x27b7_0a85, 0x2e1b_2138, 0x4d2c_6dfc,
        0x5338_0d13, 0x650a_7354, 0x766a_0abb, 0x81c2_c92e, 0x9272_2c85, 0xa2bf_e8a1, 0xa81a_664b,
        0xc24b_8b70, 0xc76c_51a3, 0xd192_e819, 0xd699_0624, 0xf40e_3585, 0x106a_a070, 0x19a4_c116,
        0x1e37_6c08, 0x2748_774c, 0x34b0_bcb5, 0x391c_0cb3, 0x4ed8_aa4a, 0x5b9c_ca4f, 0x682e_6ff3,
        0x748f_82ee, 0x78a5_636f, 0x84c8_7814, 0x8cc7_0208, 0x90be_fffa, 0xa450_6ceb, 0xbef9_a3f7,
        0xc671_78f2,
    ];

    pub fn new() -> Self {
        Self {
            state: Self::INIT,
            buffer: [0u8; 64],
            buf_len: 0,
            total_bytes: 0,
        }
    }

    pub fn update(&mut self, mut data: &[u8]) {
        self.total_bytes = self.total_bytes.saturating_add(data.len() as u64);
        if self.buf_len > 0 {
            let take = (64 - self.buf_len).min(data.len());
            self.buffer[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            data = &data[take..];
            if self.buf_len == 64 {
                let block = self.buffer;
                self.compress(&block);
                self.buf_len = 0;
            }
        }
        while data.len() >= 64 {
            let mut block = [0u8; 64];
            block.copy_from_slice(&data[..64]);
            self.compress(&block);
            data = &data[64..];
        }
        if !data.is_empty() {
            self.buffer[..data.len()].copy_from_slice(data);
            self.buf_len = data.len();
        }
    }

    pub fn finalize_hex(mut self) -> String {
        let total_bits = self.total_bytes.wrapping_mul(8);
        self.buffer[self.buf_len] = 0x80;
        self.buf_len += 1;
        if self.buf_len > 56 {
            self.buffer[self.buf_len..64].fill(0);
            let block = self.buffer;
            self.compress(&block);
            self.buf_len = 0;
        }
        self.buffer[self.buf_len..56].fill(0);
        self.buffer[56..64].copy_from_slice(&total_bits.to_be_bytes());
        let block = self.buffer;
        self.compress(&block);

        let mut digest = [0u8; 32];
        for (i, word) in self.state.iter().enumerate() {
            digest[i * 4..(i + 1) * 4].copy_from_slice(&word.to_be_bytes());
        }
        encode_hex(&digest)
    }

    fn compress(&mut self, block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = self.state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(Self::K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        self.state[0] = self.state[0].wrapping_add(a);
        self.state[1] = self.state[1].wrapping_add(b);
        self.state[2] = self.state[2].wrapping_add(c);
        self.state[3] = self.state[3].wrapping_add(d);
        self.state[4] = self.state[4].wrapping_add(e);
        self.state[5] = self.state[5].wrapping_add(f);
        self.state[6] = self.state[6].wrapping_add(g);
        self.state[7] = self.state[7].wrapping_add(h);
    }
}

fn sha256_file_hex(path: &Path) -> Result<String, String> {
    let mut file = std::fs::File::open(path)
        .map_err(|e| format!("cannot open {} for SHA-256 verification: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("cannot read {} for SHA-256 verification: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize_hex())
}

fn decode_b64_val(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

/// Strict RFC 4648 standard base64 decoder with upfront decoded-size cap.
pub fn decode_base64_bounded(input: &str, max_decoded_bytes: usize) -> Result<Vec<u8>, String> {
    let max_clean_len = max_decoded_bytes
        .saturating_div(3)
        .saturating_add(2)
        .saturating_mul(4);
    let mut clean = Vec::with_capacity(input.len().min(max_clean_len));
    for &b in input.as_bytes() {
        if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
            continue;
        }
        if clean.len() >= max_clean_len {
            return Err(format!(
                "audio payload exceeds maximum size of {max_decoded_bytes} bytes"
            ));
        }
        clean.push(b);
    }

    if clean.is_empty() {
        return Ok(Vec::new());
    }
    if clean.len() % 4 != 0 {
        return Err("invalid base64 audio payload length".to_string());
    }

    let padding = if clean.ends_with(b"==") {
        2
    } else if clean.ends_with(b"=") {
        1
    } else {
        0
    };
    let decoded_len = (clean.len() / 4) * 3 - padding;
    if decoded_len > max_decoded_bytes {
        return Err(format!(
            "audio payload exceeds maximum size of {max_decoded_bytes} bytes"
        ));
    }

    let mut out = Vec::with_capacity(decoded_len);
    let chunks = clean.chunks_exact(4);
    let last_idx = clean.len() / 4 - 1;
    for (idx, chunk) in chunks.enumerate() {
        let is_last = idx == last_idx;
        let v0 = decode_b64_val(chunk[0]).ok_or_else(|| "invalid base64 character".to_string())?;
        let v1 = decode_b64_val(chunk[1]).ok_or_else(|| "invalid base64 character".to_string())?;
        out.push((v0 << 2) | (v1 >> 4));

        if chunk[2] == b'=' {
            if !is_last || chunk[3] != b'=' {
                return Err("invalid base64 padding".to_string());
            }
            continue;
        }
        let v2 = decode_b64_val(chunk[2]).ok_or_else(|| "invalid base64 character".to_string())?;
        out.push((v1 << 4) | (v2 >> 2));

        if chunk[3] == b'=' {
            if !is_last {
                return Err("invalid base64 padding".to_string());
            }
            continue;
        }
        let v3 = decode_b64_val(chunk[3]).ok_or_else(|| "invalid base64 character".to_string())?;
        out.push((v2 << 6) | v3);
    }
    Ok(out)
}

/// Strictly validate a 16 kHz mono 16-bit PCM WAV buffer before touching disk.
pub fn validate_wav_pcm16_mono_16khz(bytes: &[u8]) -> Result<ValidatedWav, String> {
    if bytes.len() > MAX_OFFLINE_AUDIO_BYTES {
        return Err(format!(
            "WAV audio exceeds maximum size of {} MB",
            MAX_OFFLINE_AUDIO_BYTES / (1024 * 1024)
        ));
    }
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err("expected a valid RIFF/WAVE audio payload".to_string());
    }

    let mut offset = 12usize;
    let mut fmt_valid = false;
    let mut data_bytes: Option<usize> = None;

    while offset + 8 <= bytes.len() {
        let id = &bytes[offset..offset + 4];
        let chunk_size = u32::from_le_bytes([
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7],
        ]) as usize;
        let payload_start = offset + 8;
        let payload_end = payload_start
            .checked_add(chunk_size)
            .ok_or_else(|| "corrupt WAV chunk length".to_string())?;
        if payload_end > bytes.len() {
            return Err("truncated WAV chunk payload".to_string());
        }

        if id == b"fmt " {
            if chunk_size < 16 {
                return Err("WAV fmt chunk is too short".to_string());
            }
            let fmt = &bytes[payload_start..payload_start + 16];
            let audio_format = u16::from_le_bytes([fmt[0], fmt[1]]);
            let channels = u16::from_le_bytes([fmt[2], fmt[3]]);
            let sample_rate = u32::from_le_bytes([fmt[4], fmt[5], fmt[6], fmt[7]]);
            let byte_rate = u32::from_le_bytes([fmt[8], fmt[9], fmt[10], fmt[11]]);
            let block_align = u16::from_le_bytes([fmt[12], fmt[13]]);
            let bits_per_sample = u16::from_le_bytes([fmt[14], fmt[15]]);

            if audio_format != 1 {
                return Err("offline dictation requires uncompressed PCM WAV audio".to_string());
            }
            if channels != 1 {
                return Err("offline dictation requires mono (1-channel) WAV audio".to_string());
            }
            if sample_rate != 16_000 {
                return Err("offline dictation requires 16 kHz WAV audio".to_string());
            }
            if bits_per_sample != 16 || block_align != 2 || byte_rate != 32_000 {
                return Err("offline dictation requires 16-bit PCM WAV audio".to_string());
            }
            fmt_valid = true;
        } else if id == b"data" {
            data_bytes = Some(chunk_size);
            if fmt_valid {
                break;
            }
        }

        let padded = chunk_size + (chunk_size & 1);
        offset = payload_start
            .checked_add(padded)
            .ok_or_else(|| "corrupt WAV chunk offset".to_string())?;
    }

    if !fmt_valid {
        return Err("WAV audio is missing a valid fmt chunk".to_string());
    }
    let data_len = data_bytes.ok_or_else(|| "WAV audio is missing a data chunk".to_string())?;
    if data_len % 2 != 0 {
        return Err("WAV PCM16 data length must be even".to_string());
    }
    if data_len < MIN_OFFLINE_AUDIO_DATA_BYTES {
        return Err("recording is too short to transcribe".to_string());
    }
    let max_data_bytes = (MAX_OFFLINE_AUDIO_DURATION_MS as usize).saturating_mul(32);
    if data_len > max_data_bytes {
        return Err(format!(
            "recording exceeds maximum offline dictation length of {} seconds",
            MAX_OFFLINE_AUDIO_DURATION_MS / 1000
        ));
    }
    let duration_ms = (data_len as u64).saturating_mul(1000) / 32_000;

    Ok(ValidatedWav {
        data_bytes: data_len,
        duration_ms,
    })
}

/// Sanitize a BCP-47 language hint into a safe ISO-639 primary subtag for CLI flags.
pub fn sanitize_speech_language(language: Option<&str>, english_only_model: bool) -> String {
    if english_only_model {
        return "en".to_string();
    }
    let Some(raw) = language.map(str::trim).filter(|s| !s.is_empty()) else {
        return "auto".to_string();
    };
    if raw.len() > 16 || raw.starts_with('-') {
        return "auto".to_string();
    }
    let primary = raw.split(['-', '_']).next().unwrap_or("");
    if (2..=3).contains(&primary.len()) && primary.bytes().all(|b| b.is_ascii_alphabetic()) {
        primary.to_ascii_lowercase()
    } else {
        "auto".to_string()
    }
}

/// Strip Whisper silence placeholders and optional timestamp prefixes, normalizing whitespace.
pub fn clean_whisper_transcript(raw: &str) -> String {
    let mut parts = Vec::new();
    for line in raw.lines() {
        let mut trimmed = line.trim();
        // Strip leading `[00:00:00.000 --> 00:00:02.000]` if emitted by an older whisper binary.
        if trimmed.starts_with('[') {
            if let Some(close) = trimmed.find(']') {
                let bracketed = &trimmed[1..close];
                if bracketed.contains("-->") {
                    trimmed = trimmed[close + 1..].trim();
                }
            }
        }
        if trimmed.is_empty() {
            continue;
        }
        for token in trimmed.split_whitespace() {
            let lower = token.to_ascii_lowercase();
            if matches!(
                lower.as_str(),
                "[blank_audio]"
                    | "(blank_audio)"
                    | "[silence]"
                    | "(silence)"
                    | "[inaudible]"
                    | "(inaudible)"
                    | "[music]"
                    | "(music)"
            ) {
                continue;
            }
            parts.push(token);
        }
    }
    parts.join(" ")
}

/// Directory storing SHA-256-verified on-device speech models (`~/.morehelm/models/speech`).
pub fn speech_models_dir(home: &Path) -> PathBuf {
    home.join(".morehelm").join("models").join("speech")
}

fn current_home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

fn default_model_path() -> Result<PathBuf, String> {
    let home = current_home_dir()
        .ok_or_else(|| "cannot resolve home directory for offline speech models".to_string())?;
    Ok(speech_models_dir(&home).join(DEFAULT_WHISPER_MODEL_NAME))
}

fn find_whisper_cli() -> Option<PathBuf> {
    let binary_names: &[&str] = if cfg!(windows) {
        &["whisper-cli.exe", "whisper-cpp.exe"]
    } else {
        &["whisper-cli", "whisper-cpp"]
    };

    let mut candidates = Vec::new();
    if let Some(home) = current_home_dir() {
        let speech_dir = speech_models_dir(&home);
        for name in binary_names {
            candidates.push(speech_dir.join(name));
        }
        if !cfg!(windows) {
            for name in binary_names {
                candidates.push(home.join(".local/bin").join(name));
            }
        }
    }

    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            for name in binary_names {
                candidates.push(dir.join(name));
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        for name in binary_names {
            candidates.push(PathBuf::from("/opt/homebrew/bin").join(name));
            candidates.push(PathBuf::from("/usr/local/bin").join(name));
        }
    }
    #[cfg(target_os = "linux")]
    {
        for name in binary_names {
            candidates.push(PathBuf::from("/usr/local/bin").join(name));
            candidates.push(PathBuf::from("/usr/bin").join(name));
        }
    }
    #[cfg(windows)]
    {
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            let base = PathBuf::from(local_app_data);
            candidates.push(base.join("Programs").join("whisper.cpp").join("whisper-cli.exe"));
        }
        if let Some(home) = current_home_dir() {
            candidates.push(home.join("scoop").join("shims").join("whisper-cli.exe"));
        }
        if let Some(pf) = std::env::var_os("ProgramFiles") {
            candidates.push(PathBuf::from(pf).join("whisper.cpp").join("whisper-cli.exe"));
        }
    }

    candidates.into_iter().find(|p| p.is_file())
}

#[cfg(windows)]
fn windows_powershell_exe() -> PathBuf {
    if let Some(sys_root) = std::env::var_os("SystemRoot") {
        let candidate = PathBuf::from(sys_root)
            .join("System32")
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe");
        if candidate.is_file() {
            return candidate;
        }
    }
    PathBuf::from("powershell.exe")
}

/// Probe timeout for Windows `System.Speech` availability (generous enough for
/// cold .NET CLR initialization right after boot on x64 and ARM64).
#[cfg(windows)]
const WINDOWS_SPEECH_PROBE_TIMEOUT: Duration = Duration::from_secs(12);
/// Cooldown before retrying a failed/timed-out Windows `System.Speech` probe
/// so a transient cold-start timeout never permanently disables dictation.
#[cfg(any(windows, test))]
const WINDOWS_SPEECH_RETRY_COOLDOWN: Duration = Duration::from_secs(60);

#[cfg(any(windows, test))]
#[derive(Debug, Default)]
struct WindowsSpeechProbeCache {
    confirmed_available: bool,
    last_negative_at: Option<Instant>,
}

#[cfg(any(windows, test))]
impl WindowsSpeechProbeCache {
    fn get_or_probe_at(&mut self, now: Instant, probe: impl FnOnce() -> bool) -> bool {
        if self.confirmed_available {
            return true;
        }
        if let Some(last_neg) = self.last_negative_at {
            if now.saturating_duration_since(last_neg) < WINDOWS_SPEECH_RETRY_COOLDOWN {
                return false;
            }
        }
        let available = probe();
        if available {
            self.confirmed_available = true;
            self.last_negative_at = None;
        } else {
            self.last_negative_at = Some(now);
        }
        available
    }
}

#[cfg(windows)]
fn windows_speech_probe_cache() -> &'static Mutex<WindowsSpeechProbeCache> {
    static CACHE: OnceLock<Mutex<WindowsSpeechProbeCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(WindowsSpeechProbeCache::default()))
}

#[cfg(windows)]
fn probe_windows_offline_speech() -> bool {
    use std::os::windows::process::CommandExt;

    let mut cmd = Command::new(windows_powershell_exe());
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        "try { Add-Type -AssemblyName System.Speech; $c = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers().Count; if ($c -gt 0) { exit 0 } else { exit 1 } } catch { exit 1 }",
    ])
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null())
    .creation_flags(CREATE_NO_WINDOW);
    run_command_with_timeout(cmd, WINDOWS_SPEECH_PROBE_TIMEOUT, 4096)
        .map(|(code, _, _)| code == 0)
        .unwrap_or(false)
}

#[cfg(windows)]
fn windows_offline_speech_available() -> bool {
    let now = Instant::now();
    match windows_speech_probe_cache().lock() {
        Ok(mut cache) => cache.get_or_probe_at(now, probe_windows_offline_speech),
        Err(_) => probe_windows_offline_speech(),
    }
}

#[cfg(not(windows))]
fn windows_offline_speech_available() -> bool {
    false
}

/// Resolve the offline speech availability payload strictly from on-device capabilities.
pub fn resolve_offline_speech_status(
    whisper_cli: Option<&Path>,
    model_installed: bool,
    windows_speech_available: bool,
    downloading: bool,
) -> OfflineSpeechStatus {
    if whisper_cli.is_some() && model_installed {
        return OfflineSpeechStatus {
            available: true,
            engine: "whisper-cli".to_string(),
            model_installed: true,
            model_name: Some(DEFAULT_WHISPER_MODEL_NAME.to_string()),
            downloading,
            detail: Some("On-device Whisper ready (100% offline)".to_string()),
        };
    }
    if whisper_cli.is_some() && !model_installed {
        if windows_speech_available {
            return OfflineSpeechStatus {
                available: true,
                engine: "windows-speech".to_string(),
                model_installed: false,
                model_name: Some(DEFAULT_WHISPER_MODEL_NAME.to_string()),
                downloading,
                detail: Some(
                    "Windows offline speech ready; download the Whisper model for higher accuracy"
                        .to_string(),
                ),
            };
        }
        return OfflineSpeechStatus {
            available: false,
            engine: "whisper-cli".to_string(),
            model_installed: false,
            model_name: Some(DEFAULT_WHISPER_MODEL_NAME.to_string()),
            downloading,
            detail: Some(if downloading {
                "Downloading offline Whisper model...".to_string()
            } else {
                "Download the offline Whisper model (57 MB) to enable on-device dictation"
                    .to_string()
            }),
        };
    }
    if windows_speech_available {
        return OfflineSpeechStatus {
            available: true,
            engine: "windows-speech".to_string(),
            model_installed: true,
            model_name: Some("windows-system-speech".to_string()),
            downloading,
            detail: Some("Windows on-device speech recognition ready (100% offline)".to_string()),
        };
    }
    OfflineSpeechStatus {
        available: false,
        engine: "none".to_string(),
        model_installed,
        model_name: Some(DEFAULT_WHISPER_MODEL_NAME.to_string()),
        downloading,
        detail: Some(
            "Install whisper-cli (e.g. brew install whisper-cpp) for offline desktop dictation, or use OS dictation (Fn Fn / Win+H)."
                .to_string(),
        ),
    }
}

fn current_offline_speech_status() -> OfflineSpeechStatus {
    let cli = find_whisper_cli();
    let model_installed = default_model_path()
        .map(|p| p.is_file() && std::fs::metadata(&p).map(|m| m.len() > 0).unwrap_or(false))
        .unwrap_or(false);
    let win_speech = windows_offline_speech_available();
    let downloading = MODEL_DOWNLOADING.load(Ordering::Acquire);
    resolve_offline_speech_status(cli.as_deref(), model_installed, win_speech, downloading)
}

fn read_bounded_pipe<R: Read>(mut reader: R, limit: usize) -> Vec<u8> {
    let mut out = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if out.len() < limit {
                    let take = (limit - out.len()).min(n);
                    out.extend_from_slice(&chunk[..take]);
                }
            }
            Err(_) => break,
        }
    }
    out
}

fn run_command_with_timeout(
    mut cmd: Command,
    timeout: Duration,
    max_output_bytes: usize,
) -> Result<(i32, Vec<u8>, Vec<u8>), String> {
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("cannot start offline speech process: {e}"))?;

    let stdout_handle = child.stdout.take().map(|out| {
        std::thread::spawn(move || read_bounded_pipe(out, max_output_bytes))
    });
    let stderr_handle = child.stderr.take().map(|err| {
        std::thread::spawn(move || read_bounded_pipe(err, max_output_bytes))
    });

    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if start.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    if let Some(h) = stdout_handle {
                        let _ = h.join();
                    }
                    if let Some(h) = stderr_handle {
                        let _ = h.join();
                    }
                    return Err("offline speech transcription timed out".to_string());
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("offline speech process wait failed: {e}"));
            }
        }
    };

    let stdout = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let stderr = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    Ok((status.code().unwrap_or(-1), stdout, stderr))
}

struct TempWavFile {
    path: PathBuf,
}

impl TempWavFile {
    fn create(wav_bytes: &[u8]) -> Result<Self, String> {
        let mut rand_bytes = [0u8; 16];
        getrandom::fill(&mut rand_bytes)
            .map_err(|e| format!("OS random generator unavailable: {e}"))?;
        let filename = format!("morehelm-stt-{}.wav", encode_hex(&rand_bytes));
        let path = std::env::temp_dir().join(filename);

        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts
            .open(&path)
            .map_err(|e| format!("cannot create temporary WAV file: {e}"))?;
        if let Err(e) = file.write_all(wav_bytes).and_then(|_| file.flush()) {
            drop(file);
            let _ = std::fs::remove_file(&path);
            return Err(format!("cannot write temporary WAV file: {e}"));
        }
        Ok(Self { path })
    }
}

impl Drop for TempWavFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

fn apply_minimal_subprocess_env(cmd: &mut Command) {
    cmd.env_clear();
    for key in [
        "PATH",
        "HOME",
        "USERPROFILE",
        "LOCALAPPDATA",
        "SYSTEMROOT",
        "TEMP",
        "TMP",
        "LANG",
        "LC_ALL",
    ] {
        if let Some(val) = std::env::var_os(key) {
            cmd.env(key, val);
        }
    }
}

fn transcribe_with_whisper_cli(
    cli_path: &Path,
    model_path: &Path,
    wav_path: &Path,
    language: Option<&str>,
) -> Result<String, String> {
    let english_only = model_path
        .file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.contains(".en"))
        .unwrap_or(false);
    let lang = sanitize_speech_language(language, english_only);

    let mut cmd = Command::new(cli_path);
    apply_minimal_subprocess_env(&mut cmd);
    cmd.arg("-m")
        .arg(model_path)
        .arg("-f")
        .arg(wav_path)
        .arg("--no-timestamps")
        .arg("-np")
        .arg("-l")
        .arg(&lang)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let (code, stdout, stderr) =
        run_command_with_timeout(cmd, TRANSCRIBE_SUBPROCESS_TIMEOUT, MAX_SUBPROCESS_OUTPUT_BYTES)?;
    if code != 0 {
        let err_snippet = String::from_utf8_lossy(&stderr);
        let first_line = err_snippet
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .unwrap_or("non-zero exit");
        return Err(format!("whisper-cli exited with code {code}: {first_line}"));
    }
    Ok(clean_whisper_transcript(&String::from_utf8_lossy(&stdout)))
}

#[cfg(windows)]
fn transcribe_with_windows_speech(wav_path: &Path) -> Result<String, String> {
    use std::os::windows::process::CommandExt;

    let script = concat!(
        "$ErrorActionPreference = 'Stop'; ",
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ",
        "Add-Type -AssemblyName System.Speech; ",
        "$rec = New-Object System.Speech.Recognition.SpeechRecognitionEngine; ",
        "try { ",
        "$rec.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar)); ",
        "$rec.SetInputToWaveFile($env:MOREHELM_OFFLINE_WAV_PATH); ",
        "$parts = New-Object System.Collections.Generic.List[string]; ",
        "while ($true) { ",
        "$res = $rec.Recognize(); ",
        "if ($null -eq $res) { break }; ",
        "if ($res.Text) { $parts.Add($res.Text) } ",
        "}; ",
        "[Console]::Out.Write(($parts -join ' ')) ",
        "} finally { $rec.Dispose() }"
    );

    let mut cmd = Command::new(windows_powershell_exe());
    apply_minimal_subprocess_env(&mut cmd);
    cmd.env("MOREHELM_OFFLINE_WAV_PATH", wav_path)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            script,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW);

    let (code, stdout, stderr) =
        run_command_with_timeout(cmd, Duration::from_secs(30), MAX_SUBPROCESS_OUTPUT_BYTES)?;
    if code != 0 {
        let err = String::from_utf8_lossy(&stderr);
        let first = err
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .unwrap_or("speech engine failed");
        return Err(format!("Windows offline speech failed: {first}"));
    }
    Ok(clean_whisper_transcript(&String::from_utf8_lossy(&stdout)))
}

#[cfg(not(windows))]
fn transcribe_with_windows_speech(_wav_path: &Path) -> Result<String, String> {
    Err("Windows offline speech is only available on Windows".to_string())
}

fn is_loopback_http_url(url: &Url) -> bool {
    url.scheme() == "http"
        && matches!(
            url.host_str(),
            Some("127.0.0.1") | Some("localhost") | Some("::1") | Some("[::1]")
        )
}

struct PartFileCleanup {
    path: Option<PathBuf>,
}

impl PartFileCleanup {
    fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for PartFileCleanup {
    fn drop(&mut self) {
        if let Some(p) = self.path.take() {
            let _ = std::fs::remove_file(p);
        }
    }
}

/// Download a pinned model artifact over HTTPS (with optional loopback HTTP
/// allowed solely for unit tests), verify its exact SHA-256 digest while
/// streaming into a `.part` file, and atomically rename into `dest_path`.
pub async fn download_verified_file(
    url: &str,
    dest_path: &Path,
    expected_sha256: &str,
    max_bytes: u64,
    allow_http_loopback: bool,
) -> Result<u64, String> {
    let parsed = Url::parse(url).map_err(|e| format!("invalid model URL: {e}"))?;
    if parsed.scheme() != "https" && !(allow_http_loopback && is_loopback_http_url(&parsed)) {
        return Err("offline speech model downloads require HTTPS".to_string());
    }

    let expected_lower = expected_sha256.trim().to_ascii_lowercase();
    if expected_lower.len() != 64 || !expected_lower.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("invalid expected SHA-256 digest".to_string());
    }

    let redirect_policy = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= 5 {
            return attempt.error("too many redirects while downloading speech model");
        }
        let target = attempt.url();
        if target.scheme() == "https" || (allow_http_loopback && is_loopback_http_url(target)) {
            attempt.follow()
        } else {
            attempt.error("refused insecure redirect while downloading speech model")
        }
    });

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(300))
        .redirect(redirect_policy)
        .user_agent("MoreHelm-Desktop/1.0")
        .build()
        .map_err(|e| format!("cannot create model download client: {e}"))?;

    let mut response = client
        .get(parsed)
        .send()
        .await
        .map_err(|e| format!("cannot download offline speech model: {e}"))?;

    if !response.status().is_success() {
        return Err(format!(
            "speech model download failed (HTTP {})",
            response.status().as_u16()
        ));
    }
    if let Some(len) = response.content_length() {
        if len > max_bytes {
            return Err(format!(
                "speech model download exceeds maximum allowed size ({max_bytes} bytes)"
            ));
        }
    }

    if let Some(parent) = dest_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("cannot create speech models directory: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
        }
    }

    let mut rand_bytes = [0u8; 8];
    getrandom::fill(&mut rand_bytes).map_err(|e| format!("OS random generator unavailable: {e}"))?;
    let file_name = dest_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("model.bin");
    let part_path = dest_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(format!("{file_name}.part.{}", encode_hex(&rand_bytes)));

    let mut part_guard = PartFileCleanup::new(part_path.clone());
    let mut part_file = {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        opts.open(&part_path)
            .map_err(|e| format!("cannot create temporary model file: {e}"))?
    };

    let mut hasher = Sha256::new();
    let mut total_written = 0u64;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("error while downloading speech model: {e}"))?
    {
        total_written = total_written.saturating_add(chunk.len() as u64);
        if total_written > max_bytes {
            drop(part_file);
            return Err(format!(
                "speech model download exceeded maximum allowed size ({max_bytes} bytes)"
            ));
        }
        hasher.update(&chunk);
        part_file
            .write_all(&chunk)
            .map_err(|e| format!("cannot write downloaded speech model: {e}"))?;
    }
    part_file
        .flush()
        .and_then(|_| part_file.sync_all())
        .map_err(|e| format!("cannot flush downloaded speech model: {e}"))?;
    drop(part_file);

    let actual_sha256 = hasher.finalize_hex();
    if actual_sha256 != expected_lower {
        return Err(format!(
            "speech model SHA-256 verification failed (expected {expected_lower}, got {actual_sha256})"
        ));
    }

    #[cfg(windows)]
    if dest_path.exists() {
        let _ = std::fs::remove_file(dest_path);
    }

    std::fs::rename(&part_path, dest_path)
        .map_err(|e| format!("cannot move verified speech model into place: {e}"))?;
    part_guard.disarm();
    Ok(total_written)
}

#[tauri::command]
pub async fn get_offline_speech_status(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<OfflineSpeechStatus, String> {
    assert_authorized_caller(&app, &window)?;
    tokio::task::spawn_blocking(current_offline_speech_status)
        .await
        .map_err(|e| format!("offline speech status check failed: {e}"))
}

#[tauri::command]
pub async fn transcribe_offline_audio(
    app: AppHandle,
    window: WebviewWindow,
    wav_base64: String,
    language: Option<String>,
) -> Result<OfflineTranscriptionResult, String> {
    assert_authorized_caller(&app, &window)?;
    let _in_flight = AtomicFlagGuard::acquire(&TRANSCRIPTION_IN_FLIGHT)
        .ok_or_else(|| "an offline transcription is already in progress".to_string())?;

    let wav_bytes = decode_base64_bounded(&wav_base64, MAX_OFFLINE_AUDIO_BYTES)?;
    let validated = validate_wav_pcm16_mono_16khz(&wav_bytes)?;

    tokio::task::spawn_blocking(move || {
        let temp_wav = TempWavFile::create(&wav_bytes)?;
        let cli = find_whisper_cli();
        let model_path = default_model_path().ok();

        if let (Some(cli_path), Some(model)) = (cli.as_deref(), model_path.as_deref()) {
            if model.is_file() {
                let text =
                    transcribe_with_whisper_cli(cli_path, model, &temp_wav.path, language.as_deref())?;
                return Ok(OfflineTranscriptionResult {
                    text,
                    engine: "whisper-cli".to_string(),
                    duration_ms: validated.duration_ms,
                });
            }
        }

        if windows_offline_speech_available() {
            let text = transcribe_with_windows_speech(&temp_wav.path)?;
            return Ok(OfflineTranscriptionResult {
                text,
                engine: "windows-speech".to_string(),
                duration_ms: validated.duration_ms,
            });
        }

        if cli.is_some() {
            return Err(
                "Offline Whisper model is not downloaded yet. Prepare the local model first."
                    .to_string(),
            );
        }

        Err(
            "No offline desktop speech engine is installed. Install whisper-cli (e.g. brew install whisper-cpp) or use OS dictation (Fn Fn / Win+H)."
                .to_string(),
        )
    })
    .await
    .map_err(|e| format!("offline transcription worker failed: {e}"))?
}

#[tauri::command]
pub async fn prepare_offline_speech_model(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<OfflineSpeechStatus, String> {
    assert_authorized_caller(&app, &window)?;
    let _guard = AtomicFlagGuard::acquire(&MODEL_DOWNLOADING)
        .ok_or_else(|| "offline speech model download is already in progress".to_string())?;

    let dest = default_model_path()?;
    if dest.is_file() {
        let dest_check = dest.clone();
        let already_valid = tokio::task::spawn_blocking(move || {
            sha256_file_hex(&dest_check)
                .map(|digest| digest == DEFAULT_WHISPER_MODEL_SHA256)
                .unwrap_or(false)
        })
        .await
        .unwrap_or(false);

        if already_valid {
            drop(_guard);
            return tokio::task::spawn_blocking(current_offline_speech_status)
                .await
                .map_err(|e| format!("offline speech status check failed: {e}"));
        }
    }

    download_verified_file(
        DEFAULT_WHISPER_MODEL_URL,
        &dest,
        DEFAULT_WHISPER_MODEL_SHA256,
        DEFAULT_WHISPER_MODEL_MAX_BYTES,
        false,
    )
    .await?;

    drop(_guard);
    tokio::task::spawn_blocking(current_offline_speech_status)
        .await
        .map_err(|e| format!("offline speech status check failed: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::screenshot::encode_base64;

    fn make_pcm16_wav(
        sample_rate: u32,
        channels: u16,
        bits: u16,
        audio_format: u16,
        pcm_len: usize,
    ) -> Vec<u8> {
        let byte_rate = sample_rate * u32::from(channels) * u32::from(bits / 8);
        let block_align = channels * (bits / 8);
        let chunk_size = 36u32 + pcm_len as u32;
        let mut buf = Vec::with_capacity(44 + pcm_len);
        buf.extend_from_slice(b"RIFF");
        buf.extend_from_slice(&chunk_size.to_le_bytes());
        buf.extend_from_slice(b"WAVE");
        buf.extend_from_slice(b"fmt ");
        buf.extend_from_slice(&16u32.to_le_bytes());
        buf.extend_from_slice(&audio_format.to_le_bytes());
        buf.extend_from_slice(&channels.to_le_bytes());
        buf.extend_from_slice(&sample_rate.to_le_bytes());
        buf.extend_from_slice(&byte_rate.to_le_bytes());
        buf.extend_from_slice(&block_align.to_le_bytes());
        buf.extend_from_slice(&bits.to_le_bytes());
        buf.extend_from_slice(b"data");
        buf.extend_from_slice(&(pcm_len as u32).to_le_bytes());
        buf.resize(44 + pcm_len, 0u8);
        buf
    }

    #[test]
    fn sha256_matches_nist_fips_180_4_vectors() {
        assert_eq!(
            Sha256::new().finalize_hex(),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        let mut h = Sha256::new();
        h.update(b"abc");
        assert_eq!(
            h.finalize_hex(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let mut h2 = Sha256::new();
        h2.update(b"abcdbcdecdefdefgefghfghighijhijk");
        h2.update(b"ijkljklmklmnlmnomnopnopq");
        assert_eq!(
            h2.finalize_hex(),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
        // 1,000,000 'a' bytes in streaming chunks.
        let mut h3 = Sha256::new();
        let chunk = [b'a'; 1000];
        for _ in 0..1000 {
            h3.update(&chunk);
        }
        assert_eq!(
            h3.finalize_hex(),
            "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"
        );
    }

    #[test]
    fn base64_decoder_round_trips_and_enforces_bounds() {
        for sample in [
            b"".as_slice(),
            b"f",
            b"fo",
            b"foo",
            b"foob",
            b"fooba",
            b"foobar",
            &[0u8, 255, 128, 64, 1],
        ] {
            let encoded = encode_base64(sample);
            assert_eq!(decode_base64_bounded(&encoded, 1024).unwrap(), sample);
        }
        // Whitespace tolerated cleanly.
        assert_eq!(decode_base64_bounded("Zm9v\r\nYmFy", 64).unwrap(), b"foobar");
        // Size cap enforced before allocating.
        let encoded_big = encode_base64(&vec![1u8; 64]);
        assert!(decode_base64_bounded(&encoded_big, 32).is_err());
        // Invalid characters & bad length rejected.
        assert!(decode_base64_bounded("not!valid", 64).is_err());
        assert!(decode_base64_bounded("abc", 64).is_err());
        assert!(decode_base64_bounded("=AAA", 64).is_err());
    }

    #[test]
    fn wav_validator_accepts_valid_16khz_mono_pcm16_and_rejects_bad_inputs() {
        // 1 second of 16 kHz mono 16-bit PCM = 32,000 bytes.
        let valid = make_pcm16_wav(16_000, 1, 16, 1, 32_000);
        let parsed = validate_wav_pcm16_mono_16khz(&valid).expect("valid wav");
        assert_eq!(parsed.data_bytes, 32_000);
        assert_eq!(parsed.duration_ms, 1_000);

        // Extra metadata chunk before data (e.g. JUNK with odd length padded to even) is allowed.
        let mut with_extra = Vec::new();
        with_extra.extend_from_slice(b"RIFF");
        let total = (36 + 12 + 3200) as u32;
        with_extra.extend_from_slice(&total.to_le_bytes());
        with_extra.extend_from_slice(b"WAVE");
        with_extra.extend_from_slice(b"JUNK");
        with_extra.extend_from_slice(&3u32.to_le_bytes()); // odd size -> 1 pad byte
        with_extra.extend_from_slice(&[0u8; 4]);
        with_extra.extend_from_slice(&valid[12..36]); // fmt chunk
        with_extra.extend_from_slice(b"data");
        with_extra.extend_from_slice(&3200u32.to_le_bytes());
        with_extra.resize(with_extra.len() + 3200, 0u8);
        let parsed_extra = validate_wav_pcm16_mono_16khz(&with_extra).expect("wav with JUNK chunk");
        assert_eq!(parsed_extra.duration_ms, 100);

        // Wrong sample rate / channels / bit depth / format.
        assert!(validate_wav_pcm16_mono_16khz(&make_pcm16_wav(44_100, 1, 16, 1, 3200)).is_err());
        assert!(validate_wav_pcm16_mono_16khz(&make_pcm16_wav(16_000, 2, 16, 1, 3200)).is_err());
        assert!(validate_wav_pcm16_mono_16khz(&make_pcm16_wav(16_000, 1, 8, 1, 3200)).is_err());
        assert!(validate_wav_pcm16_mono_16khz(&make_pcm16_wav(16_000, 1, 16, 3, 3200)).is_err());
        // Too short (< 20 ms) or odd PCM byte count.
        assert!(validate_wav_pcm16_mono_16khz(&make_pcm16_wav(16_000, 1, 16, 1, 100)).is_err());
        assert!(validate_wav_pcm16_mono_16khz(&make_pcm16_wav(16_000, 1, 16, 1, 641)).is_err());
        // Too long (> 120 seconds = 3,840,000 bytes).
        assert!(validate_wav_pcm16_mono_16khz(&make_pcm16_wav(16_000, 1, 16, 1, 3_840_002)).is_err());
        // Non-WAV / truncated / oversized payload.
        assert!(validate_wav_pcm16_mono_16khz(b"not a wav file").is_err());
        assert!(validate_wav_pcm16_mono_16khz(&vec![0u8; MAX_OFFLINE_AUDIO_BYTES + 1]).is_err());
    }

    #[test]
    fn sanitize_speech_language_and_clean_whisper_transcript() {
        assert_eq!(sanitize_speech_language(Some("en-US"), true), "en");
        assert_eq!(sanitize_speech_language(Some("fr-FR"), true), "en");
        assert_eq!(sanitize_speech_language(Some("fr-FR"), false), "fr");
        assert_eq!(sanitize_speech_language(Some("de"), false), "de");
        assert_eq!(sanitize_speech_language(Some("--evil;rm"), false), "auto");
        assert_eq!(sanitize_speech_language(None, false), "auto");

        assert_eq!(
            clean_whisper_transcript("  Hello   world \n  [BLANK_AUDIO] "),
            "Hello world"
        );
        assert_eq!(clean_whisper_transcript("[BLANK_AUDIO]"), "");
        assert_eq!(
            clean_whisper_transcript(" (silence)  Test\tdictation [Music] "),
            "Test dictation"
        );
        assert_eq!(
            clean_whisper_transcript("[00:00:00.000 --> 00:00:01.200]   Deploy build "),
            "Deploy build"
        );
    }

    #[test]
    fn resolve_offline_speech_status_selects_strictly_offline_engines() {
        let cli = PathBuf::from("/usr/local/bin/whisper-cli");
        let ready = resolve_offline_speech_status(Some(&cli), true, false, false);
        assert!(ready.available);
        assert_eq!(ready.engine, "whisper-cli");
        assert!(ready.model_installed);
        assert_eq!(ready.model_name.as_deref(), Some(DEFAULT_WHISPER_MODEL_NAME));

        let needs_model = resolve_offline_speech_status(Some(&cli), false, false, false);
        assert!(!needs_model.available);
        assert_eq!(needs_model.engine, "whisper-cli");
        assert!(!needs_model.model_installed);

        let win_fallback = resolve_offline_speech_status(None, false, true, false);
        assert!(win_fallback.available);
        assert_eq!(win_fallback.engine, "windows-speech");
        assert!(win_fallback.model_installed);

        let none = resolve_offline_speech_status(None, false, false, false);
        assert!(!none.available);
        assert_eq!(none.engine, "none");
        assert!(none.detail.as_deref().unwrap_or("").contains("whisper-cli"));
    }

    #[test]
    fn speech_models_dir_lives_under_morehelm_models_speech() {
        let home = PathBuf::from("/home/alice");
        assert_eq!(
            speech_models_dir(&home),
            PathBuf::from("/home/alice/.morehelm/models/speech")
        );
    }

    #[tokio::test]
    async fn download_verified_file_enforces_sha256_and_atomic_rename() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let payload = b"offline-speech-model-payload-for-sha256-test";
        let mut hasher = Sha256::new();
        hasher.update(payload);
        let expected_sha = hasher.finalize_hex();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let body = payload.to_vec();
        let server = std::thread::spawn(move || {
            for _ in 0..2 {
                if let Ok((mut stream, _)) = listener.accept() {
                    let mut req = [0u8; 1024];
                    let _ = stream.read(&mut req);
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.write_all(&body);
                }
            }
        });

        let tmp = std::env::temp_dir().join(format!("morehelm-stt-dl-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        let dest = tmp.join("model.bin");
        let url = format!("http://{addr}/model.bin");

        // Wrong SHA-256 must fail and leave no final or .part files behind.
        let bad = download_verified_file(&url, &dest, &"0".repeat(64), 1024, true).await;
        assert!(bad.is_err());
        assert!(!dest.exists());
        let leftover: Vec<_> = std::fs::read_dir(&tmp).unwrap().collect();
        assert!(leftover.is_empty(), "failed download must clean up .part files");

        // Matching SHA-256 must succeed and atomically place the file.
        let bytes = download_verified_file(&url, &dest, &expected_sha, 1024, true)
            .await
            .expect("verified download");
        assert_eq!(bytes, payload.len() as u64);
        assert_eq!(std::fs::read(&dest).unwrap(), payload);

        // Non-HTTPS URL rejected when loopback HTTP override is disabled.
        let denied =
            download_verified_file("http://example.com/model.bin", &dest, &expected_sha, 1024, false)
                .await;
        assert!(denied.is_err());

        let _ = std::fs::remove_dir_all(&tmp);
        let _ = server.join();
    }

    #[tokio::test]
    async fn download_verified_file_enforces_max_bytes_and_cleans_up_part() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let payload = vec![b'x'; 2048];
        let mut hasher = Sha256::new();
        hasher.update(&payload);
        let expected_sha = hasher.finalize_hex();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let body = payload.clone();
        let server = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut req = [0u8; 1024];
                let _ = stream.read(&mut req);
                let resp = "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n";
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.write_all(&body);
            }
        });

        let tmp = std::env::temp_dir().join(format!("morehelm-stt-cap-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        let dest = tmp.join("oversize.bin");
        let url = format!("http://{addr}/oversize.bin");

        let res = download_verified_file(&url, &dest, &expected_sha, 1024, true).await;
        assert!(res.is_err(), "oversized stream must be rejected");
        assert!(!dest.exists());
        assert!(std::fs::read_dir(&tmp).unwrap().next().is_none());

        let _ = std::fs::remove_dir_all(&tmp);
        let _ = server.join();
    }

    #[cfg(unix)]
    #[test]
    fn whisper_cli_subprocess_runs_isolated_cleans_temp_wav_and_enforces_timeout() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = std::env::temp_dir().join(format!("morehelm-stt-cli-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();

        let fake_cli = tmp.join("whisper-cli");
        std::fs::write(
            &fake_cli,
            "#!/bin/sh\nset -e\nprintf '[00:00:00.000 --> 00:00:01.000]   Hello offline dictation [BLANK_AUDIO]\\n'\n",
        )
        .unwrap();
        std::fs::set_permissions(&fake_cli, std::fs::Permissions::from_mode(0o700)).unwrap();

        let fake_model = tmp.join("ggml-base.en-q5_1.bin");
        std::fs::write(&fake_model, b"model").unwrap();

        let wav = make_pcm16_wav(16_000, 1, 16, 1, 3200);
        let wav_path_snapshot;
        {
            let temp_wav = TempWavFile::create(&wav).expect("create temp wav");
            wav_path_snapshot = temp_wav.path.clone();
            assert!(wav_path_snapshot.is_file());
            let mode = std::fs::metadata(&wav_path_snapshot).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "temp WAV must be owner-only 0600");

            let text = transcribe_with_whisper_cli(&fake_cli, &fake_model, &temp_wav.path, Some("en-US"))
                .expect("fake whisper-cli succeeds");
            assert_eq!(text, "Hello offline dictation");
        }
        assert!(!wav_path_snapshot.exists(), "TempWavFile must delete audio on drop");

        // Verify timeout kills a hanging subprocess cleanly.
        let mut hang = Command::new("/bin/sleep");
        hang.arg("10").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let timed_out = run_command_with_timeout(hang, Duration::from_millis(80), 1024);
        assert!(timed_out.is_err());

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn windows_speech_probe_cache_retries_transient_false_and_keeps_confirmed_true() {
        let mut cache = WindowsSpeechProbeCache::default();
        let t0 = Instant::now();
        let mut calls = 0usize;

        // First probe fails (e.g. cold CLR timeout): cached only for cooldown.
        assert!(!cache.get_or_probe_at(t0, || {
            calls += 1;
            false
        }));
        assert_eq!(calls, 1);

        // Within cooldown: does not re-spawn PowerShell.
        assert!(!cache.get_or_probe_at(t0 + Duration::from_secs(10), || {
            calls += 1;
            true
        }));
        assert_eq!(calls, 1);

        // After cooldown: re-probes and permanently caches confirmed true.
        assert!(cache.get_or_probe_at(t0 + WINDOWS_SPEECH_RETRY_COOLDOWN, || {
            calls += 1;
            true
        }));
        assert_eq!(calls, 2);

        // Once confirmed true, stays true without spawning again.
        assert!(cache.get_or_probe_at(t0 + WINDOWS_SPEECH_RETRY_COOLDOWN * 5, || {
            calls += 1;
            false
        }));
        assert_eq!(calls, 2);
    }
}
