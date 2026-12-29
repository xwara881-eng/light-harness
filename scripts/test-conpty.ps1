param(
    [string]$Entry = (Join-Path (Split-Path -Parent $PSScriptRoot) "src\cli.ts"),
    [switch]$HomeWorkspace
)

$ErrorActionPreference = "Stop"
$temp = Join-Path ([System.IO.Path]::GetTempPath()) ("lh-conpty-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $temp | Out-Null
$env:HARNESS_CONFIG = Join-Path $temp "preferences.json"
$env:HARNESS_PROVIDER = "mock"
$env:HARNESS_SAVE_SESSIONS = "0"
$env:HARNESS_MOCK_SCRIPT = '[{"content":"conpty-fixture-ready","tool_calls":[],"usage":{"promptTokens":403}}]'
$env:HARNESS_CTX = "13056"
$env:LIGHT_HARNESS_ICONS = "auto"
Remove-Item Env:HARNESS_PLAIN -ErrorAction SilentlyContinue

try {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

public static class HarnessConPty {
    [StructLayout(LayoutKind.Sequential)] struct Coord {
        public short X, Y;
        public Coord(short x, short y) { X = x; Y = y; }
    }
    [StructLayout(LayoutKind.Sequential)] struct StartupInfo {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public int X, Y, XSize, YSize, XCount, YCount, Fill, Flags;
        public short Show, ReservedSize;
        public IntPtr Reserved2, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)] struct StartupInfoEx {
        public StartupInfo Startup;
        public IntPtr Attributes;
    }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInfo {
        public IntPtr Process, Thread;
        public int Pid, Tid;
    }
    [DllImport("kernel32", SetLastError=true)] static extern bool CreatePipe(out IntPtr read, out IntPtr write, IntPtr attr, int size);
    [DllImport("kernel32")] static extern int CreatePseudoConsole(Coord size, IntPtr input, IntPtr output, int flags, out IntPtr console);
    [DllImport("kernel32")] static extern int ResizePseudoConsole(IntPtr console, Coord size);
    [DllImport("kernel32")] static extern void ClosePseudoConsole(IntPtr console);
    [DllImport("kernel32", SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32", SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr bytes);
    [DllImport("kernel32", SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr key, IntPtr value, IntPtr size, IntPtr previous, IntPtr written);
    [DllImport("kernel32")] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcessW(string exe, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref StartupInfoEx startup, out ProcessInfo process);
    [DllImport("kernel32")] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32")] static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32")] static extern bool GetExitCodeProcess(IntPtr process, out uint code);

    static void Check(bool success) {
        if (!success) throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    static void WaitFor(StringBuilder text, string expected) {
        Stopwatch timer = Stopwatch.StartNew();
        while (timer.ElapsedMilliseconds < 5000) {
            lock (text) if (text.ToString().Contains(expected)) return;
            Thread.Sleep(10);
        }
        string tail;
        lock (text) tail = text.ToString(Math.Max(0, text.Length - 2000), Math.Min(2000, text.Length));
        throw new TimeoutException("ConPTY did not display " + expected + ". Tail: " +
            System.Text.RegularExpressions.Regex.Replace(tail, @"\u001b\[[0-?]*[ -/]*[@-~]", ""));
    }

    public static string Run(string launcher, string cwd, short cols, short rows, bool homeWorkspace) {
        IntPtr inputRead = IntPtr.Zero, inputWrite = IntPtr.Zero;
        IntPtr outputRead = IntPtr.Zero, outputWrite = IntPtr.Zero;
        IntPtr console = IntPtr.Zero, table = IntPtr.Zero;
        ProcessInfo process = new ProcessInfo();
        bool tableReady = false;
        FileStream input = null, output = null;
        Task reader = null;
        StringBuilder text = new StringBuilder();
        try {
            Check(CreatePipe(out inputRead, out inputWrite, IntPtr.Zero, 0));
            Check(CreatePipe(out outputRead, out outputWrite, IntPtr.Zero, 0));
            Marshal.ThrowExceptionForHR(CreatePseudoConsole(new Coord(cols, rows), inputRead, outputWrite, 0, out console));
            CloseHandle(inputRead); inputRead = IntPtr.Zero;
            CloseHandle(outputWrite); outputWrite = IntPtr.Zero;
            IntPtr bytes = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref bytes);
            table = Marshal.AllocHGlobal(bytes);
            Check(InitializeProcThreadAttributeList(table, 1, 0, ref bytes));
            tableReady = true;
            Check(UpdateProcThreadAttribute(table, 0, new IntPtr(0x00020016), console, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero));
            StartupInfoEx info = new StartupInfoEx();
            info.Startup.Size = Marshal.SizeOf(typeof(StartupInfoEx));
            info.Attributes = table;
            Check(CreateProcessW(launcher, new StringBuilder("\"" + launcher + "\""), IntPtr.Zero, IntPtr.Zero, false,
                0x00080000, IntPtr.Zero, cwd, ref info, out process));
            input = new FileStream(new SafeFileHandle(inputWrite, true), FileAccess.Write);
            inputWrite = IntPtr.Zero;
            output = new FileStream(new SafeFileHandle(outputRead, true), FileAccess.Read);
            outputRead = IntPtr.Zero;
            reader = Task.Run(() => {
                byte[] bytesOut = new byte[4096];
                char[] characters = new char[4096];
                Decoder decoder = Encoding.UTF8.GetDecoder();
                int count;
                while ((count = output.Read(bytesOut, 0, bytesOut.Length)) > 0) {
                    int decoded = decoder.GetChars(bytesOut, 0, count, characters, 0);
                    lock (text) text.Append(characters, 0, decoded);
                }
            });
            WaitFor(text, "Light Harness");
            string folder = "\U0001F4C1 " + cwd;
            if (homeWorkspace) {
                WaitFor(text, folder);
                lock (text) text.Clear();
            }
            Send(input, "conpty prompt\r");
            WaitFor(text, "conpty-fixture-ready");
            if (homeWorkspace) {
                WaitFor(text, folder);
                WaitFor(text, "403/13.1K");
            }
            string[] modes = { "minimal", "high", "chat-plus", "normal" };
            string[] labels = { "Minimal", "High", "Chat Plus", "Normal" };
            for (int i = 0; i < 16; i++) {
                lock (text) text.Clear();
                Marshal.ThrowExceptionForHR(ResizePseudoConsole(console, new Coord((short)(cols + i % 3 * 6), (short)(rows + i % 4))));
                int mode = i % modes.Length;
                Send(input, "/mode " + modes[mode] + "\r");
                WaitFor(text, labels[mode]);
            }
            Send(input, "/model\r");
            WaitFor(text, "Select model");
            Send(input, "\u001b[4~\r"); // End, Enter: Add provider
            WaitFor(text, "OpenAI-compatible");
            Send(input, "\u001b[4~\r"); // End, Enter: custom provider
            WaitFor(text, "\u0438\u043c\u044f \u043f\u0440\u043e\u0432\u0430\u0439\u0434\u0435\u0440\u0430");
            Send(input, "conpty-fixture-provider\r");
            WaitFor(text, "URL \u0441\u0435\u0440\u0432\u0435\u0440\u0430");
            Send(input, "invalid-url\r");
            WaitFor(text, "URL \u0434\u043e\u043b\u0436\u0435\u043d");
            Send(input, "\u001b");
            Thread.Sleep(750);
            Send(input, "\u0010");
            WaitFor(text, "\u041a\u043e\u043c\u0430\u043d\u0434\u044b");
            Send(input, "\u001b");
            Thread.Sleep(750);
            Send(input, "/exit\r");
            if (WaitForSingleObject(process.Process, 5000) != 0) throw new TimeoutException("ConPTY client did not exit");
            uint exitCode;
            Check(GetExitCodeProcess(process.Process, out exitCode));
            if (exitCode != 0) throw new Exception("ConPTY client exit code: " + exitCode);
            return cols + "x" + rows + ": start, generate, 16 mode changes with resizes, provider Esc, command palette, /exit passed"
                + (homeWorkspace ? "; home folder icon and full path on both screens passed" : "");
        } finally {
            if (process.Process != IntPtr.Zero && WaitForSingleObject(process.Process, 0) != 0) {
                TerminateProcess(process.Process, 1);
                WaitForSingleObject(process.Process, 2000);
            }
            if (input != null) input.Dispose();
            if (console != IntPtr.Zero) ClosePseudoConsole(console);
            if (reader != null) reader.Wait(1000);
            if (output != null) output.Dispose();
            if (process.Thread != IntPtr.Zero) CloseHandle(process.Thread);
            if (process.Process != IntPtr.Zero) CloseHandle(process.Process);
            if (tableReady) DeleteProcThreadAttributeList(table);
            if (table != IntPtr.Zero) Marshal.FreeHGlobal(table);
            foreach (IntPtr handle in new [] { inputRead, inputWrite, outputRead, outputWrite }) {
                if (handle != IntPtr.Zero) CloseHandle(handle);
            }
        }
    }

    static void Send(FileStream pipe, string message) {
        byte[] bytes = Encoding.UTF8.GetBytes(message);
        pipe.Write(bytes, 0, bytes.Length);
        pipe.Flush();
    }
}
'@
    $env:HARNESS_CONPTY_NODE = (Get-Command node -CommandType Application | Select-Object -First 1).Source
    $env:HARNESS_CONPTY_ENTRY = (Resolve-Path -LiteralPath $Entry).Path
    $launcher = Join-Path $temp 'conpty-client.exe'
    Add-Type -OutputAssembly $launcher -OutputType ConsoleApplication -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class ConPtyClient {
    [DllImport("kernel32", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr CreateFile(string name, uint access, uint share, IntPtr attributes, uint disposition, uint options, IntPtr template);
    [DllImport("kernel32", SetLastError=true)] static extern bool SetStdHandle(int id, IntPtr handle);
    [DllImport("kernel32", SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);

    public static int Main() {
        Attach(-10, "CONIN$");
        Attach(-11, "CONOUT$");
        Attach(-12, "CONOUT$");
        ProcessStartInfo start = new ProcessStartInfo(Environment.GetEnvironmentVariable("HARNESS_CONPTY_NODE"),
            "\"" + Environment.GetEnvironmentVariable("HARNESS_CONPTY_ENTRY") + "\"");
        start.UseShellExecute = false;
        using (Process node = Process.Start(start)) {
            node.WaitForExit();
            return node.ExitCode;
        }
    }

    static void Attach(int id, string name) {
        // Open a real read/write console handle so libuv detects the TTY.
        IntPtr handle = CreateFile(name, 0xc0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
        if (handle == new IntPtr(-1) || !SetHandleInformation(handle, 1, 1) || !SetStdHandle(id, handle))
            throw new Win32Exception(Marshal.GetLastWin32Error());
    }
}
'@
    $workspace = if ($HomeWorkspace) { [Environment]::GetFolderPath("UserProfile") } else { $temp }
    foreach ($size in @(@{Columns=80; Rows=24}, @{Columns=140; Rows=40})) {
        [HarnessConPty]::Run($launcher, $workspace, $size.Columns, $size.Rows, $HomeWorkspace.IsPresent)
    }
} finally {
    $target = (Resolve-Path -LiteralPath $temp).Path
    if ($target -eq $temp -and (Get-Item -LiteralPath $target).Parent.FullName -eq (Split-Path -Parent $temp)) {
        Remove-Item -LiteralPath $target -Recurse -Force
    }
}
