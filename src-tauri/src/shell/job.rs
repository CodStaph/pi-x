//! Kill-on-close Job Object for the packaged server's terminal shells (Windows).
//!
//! Terminal tabs start login shells through the Node server's `node-pty`, and on
//! Windows each of those is an MSYS process that owns a console device. MSYS
//! refuses to start new shells once 128 of them are in use ("console device
//! allocation failure - too many consoles in use, max consoles is 128"), and a
//! leaked one never goes away: `DesktopServer::stop()` only covers a clean quit
//! with `taskkill /T`, so a crash, a force kill from Task Manager, or the
//! `panic = "abort"` profile left every terminal shell of that run alive, and
//! they piled up across app restarts until the limit was hit.
//!
//! A job object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` moves that cleanup into
//! the kernel. The handle lives in this process for the rest of its life (see
//! `JOB`); the kernel terminates every process still in the job when the last
//! handle to it closes, which is exactly "when the app dies, however it dies".
//! Processes a member creates after joining inherit the job, so the server's
//! shells are covered without the server knowing about it.

use std::{io, process::Child};

#[cfg(windows)]
use std::{
    os::windows::io::AsRawHandle,
    sync::atomic::{AtomicUsize, Ordering},
};

#[cfg(windows)]
use windows_sys::Win32::{
    Foundation::{CloseHandle, HANDLE},
    System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_BASIC_LIMIT_INFORMATION,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    },
};

/// The armed job handle. Deliberately kept for the whole process: closing it is
/// what kills the tree, so it must not be closed while the app is still running.
/// `0` means no job is armed (not a Windows build, or attaching failed).
#[cfg(windows)]
static JOB: AtomicUsize = AtomicUsize::new(0);

/// Puts `child` (the Node server) into a job that terminates every process in it
/// when this process ends.
///
/// Call it right after spawning: a job only captures processes its member
/// creates *after* it joins, so assigning later would miss shells that already
/// exist. Failing is not fatal — quitting then falls back to `taskkill /T`.
#[cfg(windows)]
pub fn attach(child: &Child) -> io::Result<()> {
    let job = create_job()?;
    // SAFETY: `job` is a job handle we just created and `child` is a live
    // process, so both handles are valid for the call.
    let assigned =
        unsafe { AssignProcessToJobObject(job as HANDLE, child.as_raw_handle() as HANDLE) };
    if assigned == 0 {
        let error = io::Error::last_os_error();
        // SAFETY: `job` is ours and is not used again on this path.
        unsafe { CloseHandle(job as HANDLE) };
        return Err(error);
    }
    // The server is spawned once per process, so there is never a stale handle
    // to replace here — and closing one on purpose would kill a live tree.
    JOB.store(job as usize, Ordering::Release);
    Ok(())
}

/// Unix builds put the server in its own process group and signal that group on
/// quit (`terminate_process_tree`), which already reaches its shells.
#[cfg(not(windows))]
pub fn attach(_child: &Child) -> io::Result<()> {
    Ok(())
}

/// Creates a job whose members die when its last handle closes.
#[cfg(windows)]
fn create_job() -> io::Result<usize> {
    let limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        BasicLimitInformation: JOBOBJECT_BASIC_LIMIT_INFORMATION {
            LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            ..Default::default()
        },
        ..Default::default()
    };
    // SAFETY: two Win32 calls with a null name, null attributes and a struct
    // sized by `size_of`, which is what `SetInformationJobObject` expects.
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return Err(io::Error::last_os_error());
        }
        let configured = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            std::ptr::from_ref(&limits).cast(),
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if configured == 0 {
            let error = io::Error::last_os_error();
            CloseHandle(job);
            return Err(error);
        }
        Ok(job as usize)
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::create_job;
    use std::{
        os::windows::io::AsRawHandle,
        process::{Command, Stdio},
        thread,
        time::{Duration, Instant},
    };
    use windows_sys::Win32::{
        Foundation::{CloseHandle, HANDLE},
        System::JobObjects::AssignProcessToJobObject,
    };

    /// The one property the desktop app relies on: closing the job handle stops
    /// what is in it, because the process that held the handle is gone.
    #[test]
    fn closing_the_job_stops_its_processes() {
        let mut child = Command::new("ping.exe")
            .args(["-n", "30", "127.0.0.1"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn a child that lives long enough to observe");
        let job = create_job().expect("create the job");

        // SAFETY: `job` is a fresh job handle and `child` is alive.
        let assigned =
            unsafe { AssignProcessToJobObject(job as HANDLE, child.as_raw_handle() as HANDLE) };
        assert_ne!(
            assigned,
            0,
            "assign the child to the job: {}",
            std::io::Error::last_os_error()
        );
        assert!(
            child.try_wait().expect("poll the child").is_none(),
            "the child should still be running before the job closes"
        );

        // SAFETY: the handle is ours and is not used afterwards.
        unsafe { CloseHandle(job as HANDLE) };

        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            if child.try_wait().expect("poll the child").is_some() {
                return;
            }
            thread::sleep(Duration::from_millis(50));
        }
        let _ = child.kill();
        panic!("closing the job handle left its process running");
    }
}
