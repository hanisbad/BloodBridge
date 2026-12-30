// The Blood host supplies a fresh absolute destination for each request.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <winhttp.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

enum { WIDE_CAP = 32768, URL_MAX = 16384 };

static int utf16(const uint8_t *src, uint32_t len, wchar_t *dst, int cap) {
    if (!src || !len || len > 4u * (uint32_t)cap || memchr(src, 0, len)) return 0;
    int used = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (LPCSTR)src,
                                   (int)len, dst, cap - 1);
    dst[used] = 0;
    return used;
}

static int absolute_file(const wchar_t *path) {
    size_t n = wcslen(path);
    return n > 3 && ((path[0] >= 'A' && path[0] <= 'Z') ||
                     (path[0] >= 'a' && path[0] <= 'z')) &&
           path[1] == ':' && (path[2] == '\\' || path[2] == '/') &&
           !wcspbrk(path + 2, L"\":\r\n") && path[n-1] != '\\' && path[n-1] != '/';
}

static int downloader(wchar_t *exe) {
    DWORD len = GetEnvironmentVariableW(L"BLOODBRIDGE_DM", exe, WIDE_CAP);
    if (!len) {
        if (GetLastError() != ERROR_ENVVAR_NOT_FOUND) return 0;
        len = GetModuleFileNameW(NULL, exe, WIDE_CAP);
        if (!len || len >= WIDE_CAP) return 0;
        while (len && exe[len-1] != '\\') --len;
        const wchar_t name[] = L"BloodDM.exe";
        if (!len || len + ARRAYSIZE(name) > WIDE_CAP) return 0;
        memcpy(exe + len, name, sizeof(name));
    }
    if (len >= WIDE_CAP || !absolute_file(exe) ||
        _wcsicmp(exe + wcslen(exe) - 4, L".exe")) return 0;
    DWORD attrs = GetFileAttributesW(exe);
    return attrs != INVALID_FILE_ATTRIBUTES && !(attrs & FILE_ATTRIBUTE_DIRECTORY);
}

static int http_url(const wchar_t *url) {
    for (const wchar_t *p = url; *p; ++p) {
        if (*p <= 32 || *p == 127 || wcschr(L"\"\\<>^{}|\x60", *p)) return 0;
        if (*p > 127) {
            WORD flags;
            if (!GetStringTypeW(CT_CTYPE1, p, 1, &flags) ||
                (flags & (C1_SPACE | C1_CNTRL))) return 0;
        }
        if (*p == '%' && (!iswxdigit(p[1]) || !iswxdigit(p[2]))) return 0;
    }
    if (_wcsnicmp(url, L"http://", 7) && _wcsnicmp(url, L"https://", 8)) return 0;
    const wchar_t *host = wcschr(url, ':') + 3;
    size_t end = wcscspn(host, L"/?#");
    if (!end || host[end-1] == ':' || wcscspn(host, L"@%") < end) return 0;
    URL_COMPONENTS parts = {0};
    parts.dwStructSize = sizeof(parts);
    parts.dwHostNameLength = (DWORD)-1;
    return WinHttpCrackUrl(url, 0, 0, &parts) && parts.dwHostNameLength && parts.nPort;
}

int32_t bb_download(const uint8_t *url, uint32_t n, const uint8_t *dest, uint32_t dlen) {
    wchar_t link[URL_MAX + 1], path[WIDE_CAP], exe[WIDE_CAP], cmd[WIDE_CAP];
    if (n > URL_MAX || !utf16(url, n, link, ARRAYSIZE(link)) || !http_url(link) ||
        !utf16(dest, dlen, path, WIDE_CAP) || !absolute_file(path)) return -1;
    if (!downloader(exe)) return -2;
    if (GetFileAttributesW(path) != INVALID_FILE_ATTRIBUTES ||
        GetLastError() != ERROR_FILE_NOT_FOUND) return 0;

    // Each argument is quote-free and cannot end in a backslash.
    int len = swprintf(cmd, WIDE_CAP, L"\"%ls\" --get \"%ls\" \"%ls\"", exe, link, path);
    if (len < 0 || len >= 32767) return -1;
    STARTUPINFOW startup = {0};
    startup.cb = sizeof(startup);
    PROCESS_INFORMATION child;
    if (!CreateProcessW(exe, cmd, NULL, NULL, FALSE, CREATE_NO_WINDOW,
                        NULL, NULL, &startup, &child)) return 0;
    CloseHandle(child.hThread);
    DWORD wait = WaitForSingleObject(child.hProcess, 120000);
    DWORD code;
    int32_t result = 0;
    if (wait != WAIT_OBJECT_0) {
        if (TerminateProcess(child.hProcess, 1)) WaitForSingleObject(child.hProcess, INFINITE);
        if (wait == WAIT_TIMEOUT) result = -3;
    } else if (GetExitCodeProcess(child.hProcess, &code) && !code) {
        DWORD attrs = GetFileAttributesW(path);
        result = attrs != INVALID_FILE_ATTRIBUTES &&
                 !(attrs & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT));
    }
    CloseHandle(child.hProcess);
    return result;
}

// Require the standard alphabet, canonical padding and zero unused bits.
static uint32_t decode(const uint8_t *s, uint32_t n, uint8_t *out) {
    uint32_t bits = 0, count = 0, size = 0;
    if (s[n-1] == '=') --n;
    if (s[n-1] == '=') --n;
    for (uint32_t i = 0; i < n; ++i) {
        uint8_t c = s[i];
        unsigned digit;
        if (c >= 'A' && c <= 'Z') digit = c - 'A';
        else if (c >= 'a' && c <= 'z') digit = c - 'a' + 26;
        else if (c >= '0' && c <= '9') digit = c - '0' + 52;
        else if (c == '+') digit = 62;
        else if (c == '/') digit = 63;
        else return 0;
        bits = (bits << 6) | digit;
        count += 6;
        if (count >= 8) {
            count -= 8;
            out[size++] = (uint8_t)(bits >> count);
        }
    }
    return (bits & ((1u << count) - 1)) ? 0 : size;
}

static uint32_t be32(const uint8_t *p) {
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) | (p[2] << 8) | p[3];
}

static uint32_t crc32(const uint8_t *p, uint32_t len) {
    uint32_t c = UINT32_MAX;
    while (len--) {
        c ^= *p++;
        for (int i = 0; i < 8; ++i) c = (c >> 1) ^ ((c & 1) ? 0xedb88320u : 0);
    }
    return ~c;
}

static int valid_png(const uint8_t *p, uint32_t n) {
    if (n < 33 || memcmp(p, "\x89PNG\r\n\x1a\n", 8) ||
        be32(p + 8) != 13 || memcmp(p + 12, "IHDR", 4)) return 0;
    uint32_t w = be32(p + 16), h = be32(p + 20);
    if (!w || !h || w > 16384 || h > 16384 || w * h > 64000000) return 0;
    unsigned depth = p[24], color = p[25];
    if (color > 6 || color == 1 || color == 5 || p[26] || p[27] || p[28] > 1) return 0;
    int packed = (color == 0 || color == 3) && (depth == 1 || depth == 2 || depth == 4);
    if (!packed && depth != 8 && !(depth == 16 && color != 3)) return 0;

    int palette = 0, started = 0, data = 0, ended = 0;
    for (uint32_t pos = 8; n - pos >= 12;) {
        uint32_t len = be32(p + pos);
        const uint8_t *type = p + pos + 4;
        if (len > n - pos - 12 || crc32(type, len + 4) != be32(type + len + 4)) return 0;
        for (int i = 0; i < 4; ++i) {
            unsigned letter = type[i] | 32;
            if (letter < 'a' || letter > 'z') return 0;
        }
        if (type[2] & 32) return 0; // PNG reserves the third letter's case bit.
        if (!memcmp(type, "IDAT", 4)) {
            if (ended || (color == 3 && !palette)) return 0;
            started = 1;
            if (len) data = 1;
        } else if (!memcmp(type, "IEND", 4)) {
            return data && len == 0 && pos + 12 == n;
        } else if (!memcmp(type, "PLTE", 4)) {
            if (palette || started || !len || len % 3 || len > 768 || color == 0 ||
                color == 4 || (color == 3 && len / 3 > (1u << depth))) return 0;
            palette = 1;
        } else if (pos != 8) {
            if (!(type[0] & 32)) return 0; // Unknown critical chunk.
            if (started) ended = 1;
        }
        pos += len + 12;
    }
    return 0;
}

int32_t bb_png(const uint8_t *b64, uint32_t n, const uint8_t *dest, uint32_t dlen) {
    wchar_t path[WIDE_CAP], tmp[WIDE_CAP];
    if (!b64 || !n || n % 4 || n > 16 * 1024 * 1024 ||
        !utf16(dest, dlen, path, WIDE_CAP - 4) || !absolute_file(path)) return -1;
    uint8_t *bytes = malloc(n / 4 * 3);
    if (!bytes) return 0;
    uint32_t size = decode(b64, n, bytes);
    int32_t result = -1;
    if (valid_png(bytes, size)) {
        result = 0;
        swprintf(tmp, WIDE_CAP, L"%ls.tmp", path);
        HANDLE file = CreateFileW(tmp, GENERIC_WRITE, 0, NULL, CREATE_NEW,
                                  FILE_ATTRIBUTE_NORMAL, NULL);
        if (file != INVALID_HANDLE_VALUE) {
            DWORD written;
            BOOL ok = WriteFile(file, bytes, size, &written, NULL) && written == size;
            if (CloseHandle(file) && ok && MoveFileW(tmp, path)) result = 1;
            else DeleteFileW(tmp);
        }
    }
    free(bytes);
    return result;
}

static INTERNET_PORT ollama_port(void) {
    wchar_t mode[2], port[6];
    if (GetEnvironmentVariableW(L"BLOODBRIDGE_TEST_MODE", mode, 2) != 1 || mode[0] != '1')
        return 11434;
    DWORD len = GetEnvironmentVariableW(L"BLOODBRIDGE_TEST_PORT", port, ARRAYSIZE(port));
    if (!len || len >= ARRAYSIZE(port) || wcsspn(port, L"0123456789") != len) return 0;
    unsigned long value = wcstoul(port, NULL, 10);
    return value <= 65535 ? (INTERNET_PORT)value : 0;
}

int32_t bb_ollama(const uint8_t *body, uint32_t n, uint8_t *out, uint32_t cap) {
    INTERNET_PORT port = ollama_port();
    if (!port || !body || !n || !out || !cap || cap > INT32_MAX) return 0;
    HINTERNET session = WinHttpOpen(L"BloodBridge", WINHTTP_ACCESS_TYPE_NO_PROXY,
                                    NULL, NULL, 0);
    if (!session) return 0;
    HINTERNET conn = NULL, req = NULL;
    int32_t result = 0;
    if (!WinHttpSetTimeouts(session, 2000, 3000, 10000, 90000)) goto done;
    conn = WinHttpConnect(session, L"127.0.0.1", port, 0);
    if (!conn) goto done;
    req = WinHttpOpenRequest(conn, L"POST", L"/api/generate", NULL, NULL, NULL, 0);
    DWORD disable = WINHTTP_DISABLE_AUTHENTICATION | WINHTTP_DISABLE_REDIRECTS |
                    WINHTTP_DISABLE_COOKIES;
    DWORD status, len = sizeof(status);
    if (!req || !WinHttpSetOption(req, WINHTTP_OPTION_DISABLE_FEATURE, &disable, sizeof(disable)) ||
        !WinHttpSendRequest(req, L"Content-Type: application/json\r\n", (DWORD)-1,
                            (void *)body, n, n, 0) ||
        !WinHttpReceiveResponse(req, NULL) ||
        !WinHttpQueryHeaders(req, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                             NULL, &status, &len, NULL) || status != 200) goto done;
    DWORD total = 0, got;
    uint8_t extra;
    ULONGLONG start = GetTickCount64();
    while (GetTickCount64() - start < 90000) {
        // Probe one more byte at capacity so truncated responses always fail.
        if (!WinHttpReadData(req, total == cap ? &extra : out + total,
                             total == cap ? 1 : cap - total, &got)) break;
        if (!got) { result = (int32_t)total; break; }
        if (total == cap) break;
        total += got;
    }
done:
    if (req) WinHttpCloseHandle(req);
    if (conn) WinHttpCloseHandle(conn);
    WinHttpCloseHandle(session);
    return result;
}
