// Fast path for one JSON string on the normal native port. Test callers send
// JSON.stringify output. Reject unsupported escape sequences and any raw
// quote or control character. Blood validates the resulting UTF-8 bytes.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdint.h>
#include <emmintrin.h>
#include <intrin.h>
#include <string.h>

static unsigned specials(__m128i v) {
    __m128i a=_mm_cmpeq_epi8(v,_mm_set1_epi8('"'));
    __m128i b=_mm_cmpeq_epi8(v,_mm_set1_epi8('\\'));
    __m128i c=_mm_cmpeq_epi8(_mm_max_epu8(v,_mm_set1_epi8(31)),_mm_set1_epi8(31));
    return (unsigned)_mm_movemask_epi8(_mm_or_si128(c,_mm_or_si128(a,b)));
}

// The input is a length-prefixed JSON string. Only strip its outer quotes
// once the whole frame has been read. A partial header is an error.
int bb_native_read(unsigned char *buf, uint32_t limit) {
    HANDLE in=GetStdHandle(STD_INPUT_HANDLE);
    DWORD n=0,size=0;
    while(n<4) {
        DWORD got;
        if (!ReadFile(in,(char*)&size+n,4-n,&got,NULL) || !got) return n?-1:0;
        n+=got;
    }
    if (size<3 || size>limit) return -1;
    n=0;
    while(n<size) {
        DWORD got;
        if (!ReadFile(in,buf+n,size-n,&got,NULL) || !got) return -1;
        n+=got;
    }
    if(buf[0]!='"' || buf[size-1]!='"') return -1;
    unsigned char *src=buf+1, *dst=src, *end=buf+size-1;
    while(src<end) {
        if (end-src>=16) {
            __m128i v=_mm_loadu_si128((__m128i*)src);
            unsigned long pos;
            if (!_BitScanForward(&pos,specials(v))) {
                if(src!=dst) _mm_storeu_si128((__m128i*)dst,v);
                src+=16;
                dst+=16;
                continue;
            }
            if (dst!=src && pos) memmove(dst,src,pos);
            src+=pos;
            dst+=pos;
        }
        unsigned char ch=*src++;
        if (ch=='"' || ch<32) return -1;
        if (ch=='\\') {
            if (src==end) return -1;
            switch(ch=*src++){
                case '"': case '\\': case '/': break;
                case 'n': ch='\n'; break;
                case 't': ch='\t'; break;
                case 'r': ch='\r'; break;
                case 'b': ch='\b'; break;
                case 'f': ch='\f'; break;
                default: return -1;
            }
        }
        *dst++=ch;
    }
    return (int)(dst-buf-1);
}

int bb_native_write(const unsigned char *data, uint32_t len) {
    static unsigned char frame[4+1048576];
    if (len>131072+129) return 0;
    unsigned char *dst=frame+4;
    *dst++='"';
    const unsigned char *end=data+len;
    while (data<end) {
        if (end-data>=16) {
            __m128i v=_mm_loadu_si128((__m128i*)data);
            _mm_storeu_si128((__m128i*)dst,v);
            unsigned long pos;
            if (!_BitScanForward(&pos,specials(v))) {
                data+=16;
                dst+=16;
                continue;
            }
            data+=pos;
            dst+=pos;
        }
        unsigned char ch=*data++;
        if (ch=='"' || ch=='\\') *dst++='\\';
        else if (ch<32) {
            *dst++='\\';
            switch(ch) {
                case '\n': ch='n'; break;
                case '\t': ch='t'; break;
                case '\r': ch='r'; break;
                case '\b': ch='b'; break;
                case '\f': ch='f'; break;
                default: return 0;
            }
        }
        *dst++=ch;
    }
    *dst++='"';
    DWORD size=(DWORD)(dst-frame-4);
    memcpy(frame,&size,4);
    DWORD sent=0;
    HANDLE out=GetStdHandle(STD_OUTPUT_HANDLE);
    while(sent<size+4) {
        DWORD n;
        if(!WriteFile(out,frame+sent,size+4-sent,&n,NULL) || !n) return 0;
        sent+=n;
    }
    return 1;
}
