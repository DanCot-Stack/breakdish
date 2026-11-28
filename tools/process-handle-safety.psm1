Set-StrictMode -Version Latest

if (-not ('BreakDish.ProcessHandleGuard' -as [type])) {
  Add-Type -Language CSharp -ErrorAction Stop -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;

namespace BreakDish
{
    public static class ProcessHandleGuard
    {
        private const uint HandleFlagInherit = 0x00000001;
        private const int StdOutputHandle = -11;
        private const int StdErrorHandle = -12;
        private static readonly object StartLock = new object();

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr GetStdHandle(int nStdHandle);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool GetHandleInformation(IntPtr hObject, out uint lpdwFlags);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);

        private sealed class HandleState
        {
            public IntPtr Handle;
            public uint OriginalFlags;
        }

        public static bool StartWithoutInheritedStandardOutputOrError(Process process)
        {
            if (process == null) throw new ArgumentNullException("process");
            lock (StartLock)
            {
                var states = new List<HandleState>();
                var handles = new HashSet<IntPtr>();
                bool started = false;
                bool restoreFailed = false;
                try
                {
                    DisableInheritance(StdOutputHandle, handles, states);
                    DisableInheritance(StdErrorHandle, handles, states);
                    started = process.Start();
                    return started;
                }
                finally
                {
                    for (int index = states.Count - 1; index >= 0; index--)
                    {
                        var state = states[index];
                        if (!SetHandleInformation(state.Handle, HandleFlagInherit,
                            state.OriginalFlags & HandleFlagInherit))
                        {
                            restoreFailed = true;
                        }
                    }
                    if (restoreFailed)
                    {
                        var exception = new InvalidOperationException("standard-handle-restore-failed");
                        exception.Data["ProcessStarted"] = started;
                        throw exception;
                    }
                }
            }
        }

        private static void DisableInheritance(int standardHandleKind, HashSet<IntPtr> seen, List<HandleState> states)
        {
            IntPtr handle = GetStdHandle(standardHandleKind);
            if (handle == IntPtr.Zero || handle == new IntPtr(-1) || !seen.Add(handle)) return;

            uint flags;
            if (!GetHandleInformation(handle, out flags))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "standard-handle-inspection-failed");

            states.Add(new HandleState { Handle = handle, OriginalFlags = flags });
            if ((flags & HandleFlagInherit) != 0 && !SetHandleInformation(handle, HandleFlagInherit, 0))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "standard-handle-protection-failed");
        }
    }
}
'@
}

function Start-ProcessWithoutInheritedStandardHandles {
  [CmdletBinding()]
  param([Parameter(Mandatory)][System.Diagnostics.Process] $Process)

  return [BreakDish.ProcessHandleGuard]::StartWithoutInheritedStandardOutputOrError($Process)
}

Export-ModuleMember -Function Start-ProcessWithoutInheritedStandardHandles
