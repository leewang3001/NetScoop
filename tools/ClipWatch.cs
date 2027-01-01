// ClipWatch: tiny helper that polls the Windows clipboard sequence number and emits
// one JSON line per change: {"seq":<uint>,"text":"..."} on stdout.
// Why: Electron's clipboard API cannot tell a re-copy of the same text apart from no change.
// The sequence number lets NetScoop re-trigger the same URL when it is copied again.
// Built by scripts/build-clipwatch.ps1 (csc.exe from .NET Framework 4.x, in-box on Win10/11).
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class ClipWatch
{
    [DllImport("user32.dll")] private static extern uint GetClipboardSequenceNumber();
    [DllImport("user32.dll")] private static extern bool OpenClipboard(IntPtr hWndNewOwner);
    [DllImport("user32.dll")] private static extern bool CloseClipboard();
    [DllImport("user32.dll")] private static extern IntPtr GetClipboardData(uint uFormat);
    [DllImport("user32.dll")] private static extern bool IsClipboardFormatAvailable(uint format);
    [DllImport("kernel32.dll")] private static extern IntPtr GlobalLock(IntPtr hMem);
    [DllImport("kernel32.dll")] private static extern bool GlobalUnlock(IntPtr hMem);
    [DllImport("kernel32.dll")] private static extern UIntPtr GlobalSize(IntPtr hMem);

    private const uint CF_UNICODETEXT = 13;

    private static string ReadClipboardText()
    {
        for (int attempt = 0; attempt < 3; attempt++)
        {
            try
            {
                if (!IsClipboardFormatAvailable(CF_UNICODETEXT)) return "";
                if (!OpenClipboard(IntPtr.Zero)) { Thread.Sleep(10); continue; }
                try
                {
                    IntPtr h = GetClipboardData(CF_UNICODETEXT);
                    if (h == IntPtr.Zero) return "";
                    IntPtr p = GlobalLock(h);
                    if (p == IntPtr.Zero) return "";
                    try
                    {
                        ulong bytes = GlobalSize(h).ToUInt64();
                        int chars = (int)(bytes / 2);
                        if (chars > 131072) chars = 131072; // cap at 256K UTF-16 code units
                        string s = Marshal.PtrToStringUni(p, chars);
                        int z = s.IndexOf('\0');
                        if (z >= 0) s = s.Substring(0, z);
                        return s;
                    }
                    finally { GlobalUnlock(h); }
                }
                finally { CloseClipboard(); }
            }
            catch
            {
                Thread.Sleep(10);
            }
        }
        return "";
    }

    private static string JsonString(string s)
    {
        StringBuilder sb = new StringBuilder(s.Length + 16);
        sb.Append('"');
        foreach (char c in s)
        {
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                case '\b': sb.Append("\\b"); break;
                case '\f': sb.Append("\\f"); break;
                default:
                    if (c < 0x20 || c > 0x7e)
                    {
                        sb.Append("\\u");
                        sb.Append(((int)c).ToString("x4"));
                    }
                    else sb.Append(c);
                    break;
            }
        }
        sb.Append('"');
        return sb.ToString();
    }

    private static int Main(string[] args)
    {
        int interval = 100;
        if (args.Length > 0) int.TryParse(args[0], out interval);
        if (interval < 20) interval = 20;

        Console.OutputEncoding = new UTF8Encoding(false);

        // Exit as soon as the parent closes our stdin (parent gone / disposed).
        Thread parentWatch = new Thread(delegate()
        {
            try { Console.In.Read(); } catch { }
            Environment.Exit(0);
        });
        parentWatch.IsBackground = true;
        parentWatch.Start();

        uint lastSeq = 0;
        bool first = true;
        while (true)
        {
            uint seq = GetClipboardSequenceNumber();
            if (seq != lastSeq || first)
            {
                string text = ReadClipboardText();
                Console.Out.WriteLine("{\"seq\":" + seq.ToString() + ",\"text\":" + JsonString(text) + "}");
                Console.Out.Flush();
                lastSeq = seq;
                first = false;
            }
            Thread.Sleep(interval);
        }
    }
}
