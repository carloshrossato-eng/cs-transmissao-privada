package com.cstransmissao.tv;

import android.content.Context;
import android.net.Uri;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.Collections;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Servidorzinho HTTP só da rede de casa: o celular abre a página (pelo QR code),
 * cola o link da transmissão e envia para a TV.
 *
 * Proteções: exige o código secreto que só aparece no QR da TV; trava depois de
 * várias tentativas erradas; aceita só links http(s) curtos; lê no máximo 8 KB.
 */
class LinkServer extends Thread {
    interface Listener {
        void onLink(String url);
    }

    private static final int FIRST_PORT = 8723;
    private static final int MAX_REQUEST = 8 * 1024;
    private static final int MAX_BAD_PINS = 20;
    private static final Pattern URL_IN_TEXT = Pattern.compile("https?://[^\\s<>\"']+", Pattern.CASE_INSENSITIVE);

    private final Context ctx;
    private final Listener listener;
    private final String pin;
    private ServerSocket socket;
    private volatile boolean running = true;
    private int badPins = 0;

    LinkServer(Context ctx, Listener listener) {
        super("link-server");
        setDaemon(true);
        this.ctx = ctx.getApplicationContext();
        this.listener = listener;
        SecureRandom r = new SecureRandom();
        this.pin = String.format(Locale.ROOT, "%06d", r.nextInt(1_000_000));
        for (int p = FIRST_PORT; p < FIRST_PORT + 10 && socket == null; p++) {
            try {
                socket = new ServerSocket(p);
            } catch (IOException ignored) {
                // porta ocupada: tenta a próxima
            }
        }
    }

    /** Endereço que vai no QR code, ou "" se a TV Box não estiver na rede. */
    String address() {
        String ip = localIp();
        if (ip == null || socket == null) return "";
        return "http://" + ip + ":" + socket.getLocalPort() + "/?k=" + pin;
    }

    void shutdown() {
        running = false;
        try {
            if (socket != null) socket.close();
        } catch (IOException ignored) {
        }
    }

    @Override
    public void run() {
        if (socket == null) return;
        while (running) {
            try {
                final Socket c = socket.accept();
                new Thread(new Runnable() {
                    @Override
                    public void run() {
                        handle(c);
                    }
                }, "link-client").start();
            } catch (IOException e) {
                if (!running) return;
            }
        }
    }

    private void handle(Socket c) {
        try (Socket s = c) {
            s.setSoTimeout(5000);
            InputStream in = s.getInputStream();
            OutputStream out = s.getOutputStream();

            String head = readHead(in);
            if (head == null) return;
            String[] lines = head.split("\r\n");
            String[] req = lines[0].split(" ");
            if (req.length < 2) return;
            String method = req[0];
            String path = req[1];
            int qs = path.indexOf('?');
            String route = qs >= 0 ? path.substring(0, qs) : path;

            int len = 0;
            for (String l : lines) {
                if (l.toLowerCase(Locale.ROOT).startsWith("content-length:")) {
                    try {
                        len = Integer.parseInt(l.substring(15).trim());
                    } catch (NumberFormatException ignored) {
                        len = -1;
                    }
                }
            }

            if ("GET".equals(method) && "/".equals(route)) {
                send(out, 200, "text/html; charset=utf-8", asset("phone.html"));
            } else if ("GET".equals(method) && "/tokens.css".equals(route)) {
                send(out, 200, "text/css; charset=utf-8", asset("tokens.css"));
            } else if ("POST".equals(method) && "/enviar".equals(route)) {
                if (len < 0 || len > 4096) {
                    reply(out, 413, false, "Texto grande demais.");
                    return;
                }
                Map<String, String> form = parseForm(new String(readBody(in, len), StandardCharsets.UTF_8));
                handleSend(out, form);
            } else {
                send(out, 404, "text/plain; charset=utf-8", "Não encontrado".getBytes(StandardCharsets.UTF_8));
            }
        } catch (IOException ignored) {
            // conexão caiu: nada a fazer
        }
    }

    private void handleSend(OutputStream out, Map<String, String> form) throws IOException {
        synchronized (this) {
            if (badPins >= MAX_BAD_PINS) {
                reply(out, 429, false, "Muitas tentativas. Feche e abra o app na TV.");
                return;
            }
            if (!pin.equals(form.get("k"))) {
                badPins++;
                reply(out, 403, false, "Código vencido. Escaneie de novo o QR code da TV.");
                return;
            }
        }
        String url = validLink(form.get("link"));
        if (url == null) {
            reply(out, 400, false, "Isso não parece o link da transmissão. Copie o link inteiro (começa com https://).");
            return;
        }
        listener.onLink(url);
        reply(out, 200, true, "Pronto! A transmissão está abrindo na TV.");
    }

    /** Acha o link no texto colado (o WhatsApp às vezes cola texto junto) e confere se é válido. */
    static String validLink(String text) {
        if (text == null) return null;
        Matcher m = URL_IN_TEXT.matcher(text.trim());
        if (!m.find()) return null;
        String url = m.group();
        while (url.endsWith(".") || url.endsWith(",") || url.endsWith(")")) url = url.substring(0, url.length() - 1);
        if (url.length() > 500) return null;
        Uri u = Uri.parse(url);
        String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.ROOT);
        if (!scheme.equals("https") && !scheme.equals("http")) return null;
        if (u.getHost() == null || u.getHost().isEmpty() || u.getUserInfo() != null) return null;
        String p = u.getPath() == null ? "" : u.getPath();
        if (p.isEmpty() || p.equals("/")) return null; // falta o código da sala
        return url;
    }

    private static String readHead(InputStream in) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        int b;
        int state = 0;
        while ((b = in.read()) != -1) {
            buf.write(b);
            if (buf.size() > MAX_REQUEST) return null;
            // procura \r\n\r\n
            state = (b == '\r') ? (state == 2 ? 3 : 1) : (b == '\n' && (state == 1 || state == 3)) ? state + 1 : 0;
            if (state == 4) return buf.toString("ISO-8859-1");
        }
        return null;
    }

    private static byte[] readBody(InputStream in, int len) throws IOException {
        byte[] body = new byte[len];
        int off = 0;
        while (off < len) {
            int n = in.read(body, off, len - off);
            if (n < 0) break;
            off += n;
        }
        return body;
    }

    private static Map<String, String> parseForm(String body) {
        Map<String, String> map = new HashMap<>();
        for (String pair : body.split("&")) {
            int i = pair.indexOf('=');
            if (i <= 0) continue;
            try {
                map.put(URLDecoder.decode(pair.substring(0, i), "UTF-8"), URLDecoder.decode(pair.substring(i + 1), "UTF-8"));
            } catch (Exception ignored) {
            }
        }
        return map;
    }

    private byte[] asset(String name) throws IOException {
        try (InputStream in = ctx.getAssets().open(name)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] b = new byte[8192];
            int n;
            while ((n = in.read(b)) > 0) out.write(b, 0, n);
            return out.toByteArray();
        }
    }

    private static void reply(OutputStream out, int code, boolean ok, String msg) throws IOException {
        String json = "{\"ok\":" + ok + ",\"msg\":\"" + msg.replace("\"", "'") + "\"}";
        send(out, code, "application/json; charset=utf-8", json.getBytes(StandardCharsets.UTF_8));
    }

    private static void send(OutputStream out, int code, String type, byte[] body) throws IOException {
        String head = "HTTP/1.1 " + code + " X\r\n"
                + "Content-Type: " + type + "\r\n"
                + "Content-Length: " + body.length + "\r\n"
                + "Cache-Control: no-store\r\n"
                + "X-Content-Type-Options: nosniff\r\n"
                + "Referrer-Policy: no-referrer\r\n"
                + "Connection: close\r\n\r\n";
        out.write(head.getBytes(StandardCharsets.ISO_8859_1));
        out.write(body);
        out.flush();
    }

    /** IPv4 da rede de casa (Wi-Fi ou cabo). */
    static String localIp() {
        try {
            String fallback = null;
            for (NetworkInterface ni : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!ni.isUp() || ni.isLoopback() || ni.isVirtual()) continue;
                for (InetAddress a : Collections.list(ni.getInetAddresses())) {
                    if (!(a instanceof Inet4Address) || !a.isSiteLocalAddress()) continue;
                    String name = ni.getName();
                    if (name.startsWith("wlan") || name.startsWith("eth")) return a.getHostAddress();
                    if (fallback == null) fallback = a.getHostAddress();
                }
            }
            return fallback;
        } catch (Exception e) {
            return null;
        }
    }
}
