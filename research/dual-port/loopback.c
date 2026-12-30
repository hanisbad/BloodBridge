// Disposable Windows benchmark host. One listener, one authenticated peer,
// one synchronous dispatch loop. Windows handles WebSocket framing and masks.
#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0A00
#include <winsock2.h>
#include <windows.h>
#include <bcrypt.h>
#include <websocket.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

static SOCKET listener = INVALID_SOCKET, peer = INVALID_SOCKET;
static WEB_SOCKET_HANDLE ws;
static char authority[32];
static unsigned char tickets[128];
static ULONGLONG expires;
static int binary;

void bb_close(void) {
    if (ws) {
        WebSocketAbortHandle(ws);
        WebSocketDeleteHandle(ws);
        ws = NULL;
    }
    if (peer != INVALID_SOCKET) closesocket(peer);
    if (listener != INVALID_SOCKET) closesocket(listener);
    peer = listener = INVALID_SOCKET;
    SecureZeroMemory(tickets, sizeof(tickets));
    WSACleanup();
}

// Deliver independent client and server proofs over the native port only.
// Each session accepts precisely one connection attempt.
uint32_t bb_open(unsigned char *proofs) {
    WSADATA info;
    if (WSAStartup(MAKEWORD(2,2), &info)) return 0;
    unsigned char entropy[64];
    if (BCryptGenRandom(NULL, entropy, sizeof(entropy), BCRYPT_USE_SYSTEM_PREFERRED_RNG)) goto bad;
    static const char hex[] = "0123456789abcdef";
    for (int i=0; i<64; i++) {
        tickets[i*2] = hex[entropy[i] >> 4];
        tickets[i*2+1] = hex[entropy[i] & 15];
    }
    SecureZeroMemory(entropy, sizeof(entropy));
    listener = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    BOOL yes = TRUE;
    struct sockaddr_in addr = {0};
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    int n = sizeof(addr);
    if (listener == INVALID_SOCKET ||
        setsockopt(listener,SOL_SOCKET,SO_EXCLUSIVEADDRUSE,(char*)&yes,sizeof(yes)) ||
        bind(listener,(struct sockaddr*)&addr,sizeof(addr)) || listen(listener,1) ||
        getsockname(listener,(struct sockaddr*)&addr,&n)) goto bad;
    uint32_t port = ntohs(addr.sin_port);
    snprintf(authority,sizeof(authority),"127.0.0.1:%u",port);
    memcpy(proofs,tickets,sizeof(tickets));
    expires = GetTickCount64()+5000;
    return port;
bad:
    bb_close();
    return 0;
}

static int send_all(const char *data, int size) {
    while (size) {
        int n = send(peer,data,size,0);
        if (n<=0) return 0;
        data+=n;
        size-=n;
    }
    return 1;
}

static int during_setup(void) {
    ULONGLONG now = GetTickCount64();
    if (now>=expires) return 0;
    DWORD timeout = (DWORD)(expires-now);
    return !setsockopt(peer,SOL_SOCKET,SO_RCVTIMEO,(char*)&timeout,sizeof(timeout));
}

static int upgrade(const char *origin, size_t length) {
    char request[8192], response[2048];
    size_t size = 0;
    for (;;) {
        if (!during_setup()) return 0;
        int n = recv(peer,request+size,(int)(sizeof(request)-size-1),0);
        if (n<=0 || memchr(request+size,0,n)) return 0;
        size+=n;
        request[size]=0;
        if (size>=4 && !memcmp(request+size-4,"\r\n\r\n",4)) break;
        if (size>=sizeof(request)-1) return 0;
    }
    const char path[]="GET /v1 HTTP/1.1\r\n";
    if (size<sizeof(path) || memcmp(request,path,sizeof(path)-1)) return 0;
    WEB_SOCKET_HTTP_HEADER headers[64], *answer=NULL;
    ULONG count=0, out=0;
    int host_ok=0, origin_ok=0;
    char *p=request+sizeof(path)-1;
    while (strcmp(p,"\r\n")) {
        char *next=strstr(p,"\r\n");
        if (!next || count>=64 || next==p) return 0;
        *next=0;
        char *v=strchr(p,':');
        if (!v || v==p) return 0;
        *v++=0;
        for (char *c=p; *c; ++c) if (*c<=32 || *c>=127) return 0;
        while (*v==' ' || *v=='\t') v++;
        if (!_stricmp(p,"Host")) {
            if (host_ok || strcmp(v,authority)) return 0;
            host_ok=1;
        } else if (!_stricmp(p,"Origin")) {
            if (origin_ok || strlen(v)!=length || memcmp(v,origin,length)) return 0;
            origin_ok=1;
        } else if (!_stricmp(p,"Content-Length") || !_stricmp(p,"Transfer-Encoding")) return 0;
        headers[count++] = (WEB_SOCKET_HTTP_HEADER){p,(ULONG)strlen(p),v,(ULONG)strlen(v)};
        p=next+2;
    }
    if (!host_ok || !origin_ok) return 0;
    ULONG capacity=256*1024;
    WEB_SOCKET_PROPERTY prop={WEB_SOCKET_RECEIVE_BUFFER_SIZE_PROPERTY_TYPE,&capacity,sizeof(capacity)};
    if (FAILED(WebSocketCreateServerHandle(&prop,1,&ws)) ||
        FAILED(WebSocketBeginServerHandshake(ws,NULL,NULL,0,headers,count,&answer,&out))) return 0;
    int offset=snprintf(response,sizeof(response),"HTTP/1.1 101 Switching Protocols\r\n");
    for (ULONG i=0; i<out; i++) {
        WEB_SOCKET_HTTP_HEADER *h=&answer[i];
        int more=snprintf(response+offset,sizeof(response)-offset,"%.*s: %.*s\r\n",
            (int)h->ulNameLength,h->pcName,(int)h->ulValueLength,h->pcValue);
        if (more<=0 || more>=(int)sizeof(response)-offset-2) return 0;
        offset+=more;
    }
    memcpy(response+offset,"\r\n",2);
    return send_all(response,offset+2) && SUCCEEDED(WebSocketEndServerHandshake(ws));
}

// Complete partial writes before releasing the buffers to the protocol engine.
static int send_buffers(WEB_SOCKET_BUFFER *data, ULONG count, DWORD *sent) {
    WSABUF buffers[4];
    if (!count || count > 4) return 0;
    for (ULONG i=0; i<count; i++) {
        buffers[i].buf=(char*)data[i].Data.pbBuffer;
        buffers[i].len=data[i].Data.ulBufferLength;
    }
    ULONG first=0;
    while (first<count) {
        DWORD n=0;
        if (WSASend(peer,buffers+first,count-first,&n,0,NULL,NULL) || !n) return 0;
        *sent+=n;
        while (first<count && n>=buffers[first].len) {
            n-=buffers[first++].len;
        }
        if (first<count) {
            buffers[first].buf+=n;
            buffers[first].len-=n;
        }
    }
    return 1;
}

// Finish every network action before returning the borrowed buffers.
static int drive(unsigned char *dest, ULONG cap, WEB_SOCKET_BUFFER_TYPE *kind) {
    for (;;) {
        WEB_SOCKET_BUFFER data[4];
        WEB_SOCKET_ACTION action;
        WEB_SOCKET_BUFFER_TYPE type;
        void *ctx;
        ULONG count=4;
        if (FAILED(WebSocketGetAction(ws,WEB_SOCKET_ALL_ACTION_QUEUE,data,&count,&action,&type,NULL,&ctx))
            || action==WEB_SOCKET_NO_ACTION) return -1;
        ULONG used=0;
        int result=-1, done=0;
        switch (action) {
        case WEB_SOCKET_RECEIVE_FROM_NETWORK_ACTION: {
            if (count!=1 || (expires && !during_setup())) { done=1; break; }
            int n=recv(peer,(char*)data[0].Data.pbBuffer,data[0].Data.ulBufferLength,0);
            if (n<=0) done=1;
            else used=(ULONG)n;
            break;
        }
        case WEB_SOCKET_SEND_TO_NETWORK_ACTION:
            if (!send_buffers(data,count,&used)) done=1;
            break;
        case WEB_SOCKET_INDICATE_SEND_COMPLETE_ACTION:
            if (!dest) { done=1; result=1; }
            break;
        case WEB_SOCKET_INDICATE_RECEIVE_COMPLETE_ACTION:
            done=1;
            if (!dest || count!=1) break;
            *kind=type;
            if (type==WEB_SOCKET_CLOSE_BUFFER_TYPE) { result=0; break; }
            if (data[0].Data.ulBufferLength>cap) break;
            result=(int)data[0].Data.ulBufferLength;
            if (result) memcpy(dest,data[0].Data.pbBuffer,result);
            break;
        default: done=1; break;
        }
        WebSocketCompleteAction(ws,ctx,used);
        if (done) return result;
    }
}

int bb_read(unsigned char *dest, uint32_t cap) {
    WEB_SOCKET_BUFFER_TYPE end=binary?WEB_SOCKET_BINARY_MESSAGE_BUFFER_TYPE:WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE;
    WEB_SOCKET_BUFFER_TYPE part=binary?WEB_SOCKET_BINARY_FRAGMENT_BUFFER_TYPE:WEB_SOCKET_UTF8_FRAGMENT_BUFFER_TYPE;
    int n=0;
    for (;;) {
        WEB_SOCKET_BUFFER_TYPE kind;
        if (FAILED(WebSocketReceive(ws,NULL,NULL))) return -1;
        int got=drive(dest+n,cap-n,&kind);
        if (got<0) return -1;
        if (kind==WEB_SOCKET_CLOSE_BUFFER_TYPE) return n?-1:0;
        if (kind!=end && kind!=part) return -1;
        n+=got;
        if (kind==end) return n?n:-1;
        // An empty final continuation can follow a fragment that filled cap.
        // drive() rejects any additional payload before copying it.
    }
}

int bb_send(const unsigned char *data, uint32_t size) {
    WEB_SOCKET_BUFFER buf;
    buf.Data.pbBuffer=(PBYTE)data;
    buf.Data.ulBufferLength=size;
    WEB_SOCKET_BUFFER_TYPE kind=binary?WEB_SOCKET_BINARY_MESSAGE_BUFFER_TYPE:WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE;
    return SUCCEEDED(WebSocketSend(ws,kind,&buf,NULL)) && drive(NULL,0,NULL)==1;
}

int bb_accept(const char *origin, uint32_t length, int use_binary) {
    fd_set read;
    FD_ZERO(&read);
    FD_SET(listener,&read);
    struct timeval timeout={5,0};
    if (select(0,&read,NULL,NULL,&timeout)!=1) return 0;
    struct sockaddr_in remote;
    int size=sizeof(remote);
    peer=accept(listener,(struct sockaddr*)&remote,&size);
    closesocket(listener);
    listener=INVALID_SOCKET;
    if (peer==INVALID_SOCKET || remote.sin_addr.s_addr!=htonl(INADDR_LOOPBACK)) return 0;
    BOOL yes=TRUE;
    DWORD ms=5000;
    if (setsockopt(peer,IPPROTO_TCP,TCP_NODELAY,(char*)&yes,sizeof(yes)) ||
        setsockopt(peer,SOL_SOCKET,SO_SNDTIMEO,(char*)&ms,sizeof(ms)) || !upgrade(origin,length)) return 0;
    unsigned char client[64];
    if (bb_read(client,sizeof(client))!=64 || GetTickCount64()>=expires) return 0;
    volatile unsigned diff=0;
    for (int i=0;i<64;i++) diff |= client[i]^tickets[i];
    if (diff || !bb_send(tickets+64,64)) return 0;
    SecureZeroMemory(tickets,sizeof(tickets));
    expires=0;
    ms=120000;
    int capacity=512*1024;
    if (setsockopt(peer,SOL_SOCKET,SO_SNDBUF,(char*)&capacity,sizeof(capacity)) ||
        setsockopt(peer,SOL_SOCKET,SO_RCVBUF,(char*)&capacity,sizeof(capacity))) return 0;
    binary=use_binary;
    return !setsockopt(peer,SOL_SOCKET,SO_RCVTIMEO,(char*)&ms,sizeof(ms));
}
