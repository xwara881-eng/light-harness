// A Job Object owns the entire process tree even if cmd.exe exits before its
// children. Closing its sole handle terminates any remaining members.
const script = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

public static class HarnessJob {
    [StructLayout(LayoutKind.Sequential)] struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)] struct ExtendedLimits {
        public BasicLimits Basic;
        public ulong ReadOperations, WriteOperations, OtherOperations;
        public ulong ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [DllImport("kernel32", SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr attributes, IntPtr name);
    [DllImport("kernel32", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimits limits, int length);
    [DllImport("kernel32", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32")] static extern IntPtr GetCurrentProcess();

    public static int Run(string shell, string command) {
        IntPtr job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
        var limits = new ExtendedLimits();
        limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(ExtendedLimits))) ||
            !AssignProcessToJobObject(job, GetCurrentProcess())) {
            throw new Win32Exception(Marshal.GetLastWin32Error());
        }

        // The parent holds the write end of stdin. EOF also stops the job if
        // the CLI is forcibly terminated before its cleanup handlers can run.
        var monitor = new Thread(() => {
            try { Console.OpenStandardInput().ReadByte(); }
            finally { Environment.Exit(1); }
        });
        monitor.IsBackground = true;
        monitor.Start();

        var start = new ProcessStartInfo(shell, "/d /s /c \"" + command + "\"");
        start.UseShellExecute = false;
        start.CreateNoWindow = true;
        start.RedirectStandardInput = true;
        using (var child = Process.Start(start)) {
            child.StandardInput.Close();
            child.WaitForExit();
            return child.ExitCode;
        }
    }
}
'@
    $jobCommand = $env:LIGHT_HARNESS_JOB_COMMAND
    [Environment]::SetEnvironmentVariable('LIGHT_HARNESS_JOB_COMMAND', $null)
    exit [HarnessJob]::Run($env:ComSpec, $jobCommand)
} catch {
    [Console]::Error.WriteLine($_.Exception.GetBaseException().Message)
    exit 1
}`;

export const windowsJobArgs = ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
