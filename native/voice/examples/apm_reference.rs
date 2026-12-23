//! Runs recorded blocks through the bundled WebRTC AudioProcessing, outside any
//! call: the reference of the echo measurement in test/echo-lab.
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
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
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
