//! Runs recorded blocks through the bundled WebRTC AudioProcessing, outside any
//! call: the reference of the echo measurement in test/echo-lab. `--gate` runs
//! the owner's reference gate over a script of pulls, captures and closes.
use std::ffi::{c_char, c_int, CStr, CString};

extern crate webrtc_sys;

extern "C" {
    fn voice_test_apm_offline(
        input: *const c_char,
        output: *const c_char,
        echo: c_int,
        agc: c_int,
        noise: c_int,
        config_out: *mut c_char,
        config_size: usize,
    ) -> c_int;
    fn voice_test_reference_gate(script: *const c_char, result: *mut c_char);
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let [mode, script] = args.as_slice() {
        if mode == "--gate" {
            let mut result = vec![0u8; script.len()];
            let script = CString::new(script.as_str()).expect("script without NUL");
            // SAFETY: the callee writes one character for each one of the script.
            unsafe { voice_test_reference_gate(script.as_ptr(), result.as_mut_ptr().cast()) };
            println!("{}", String::from_utf8_lossy(&result));
            return;
        }
    }
    let [input, output, echo, agc, noise] = args.as_slice() else {
        eprintln!("usage: apm_reference <records.bin> <out.pcm> <aec 0|1> <agc 0|1> <ns 0|1>");
        std::process::exit(2);
    };
    let flag = |value: &String| c_int::from(value == "1");
    let path = |value: &String| CString::new(value.as_str()).expect("path without NUL");
    let (input, output) = (path(input), path(output));
    let mut config = vec![0 as c_char; 8192];
    // SAFETY: the pointers outlive the call and the size matches the buffer.
    let result = unsafe {
        voice_test_apm_offline(
            input.as_ptr(),
            output.as_ptr(),
            flag(echo),
            flag(agc),
            flag(noise),
            config.as_mut_ptr(),
            config.len(),
        )
    };
    // SAFETY: the callee terminates the text within the buffer.
    println!(
        "{}",
        unsafe { CStr::from_ptr(config.as_ptr()) }.to_string_lossy()
    );
    std::process::exit(result);
}
