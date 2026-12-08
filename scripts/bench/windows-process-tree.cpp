// Isolated Windows fixture runner. Only its newly created job is measured.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <psapi.h>
#include <chrono>
#include <cstdio>
#include <cwchar>
#include <string>
#include <vector>

namespace {
using Clock = std::chrono::steady_clock;

struct Handle {
    HANDLE value;
    ~Handle() { if (value) CloseHandle(value); }
};

int failure(const char* operation) {
    std::fprintf(stderr, "%s failed (Windows error %lu)\n", operation, GetLastError());
    return 1;
}

// Quote a single CRT argument, including backslashes before quotes and the
// closing delimiter. No command interpreter is involved.
std::wstring quote(const wchar_t* arg) {
    std::wstring out = L"\"";
    size_t slashes = 0;
    for (const wchar_t* p = arg; *p; ++p) {
        if (*p == L'\\') {
            ++slashes;
        } else {
            out.append(*p == L'"' ? 2 * slashes + 1 : slashes, L'\\');
            out += *p;
            slashes = 0;
        }
    }
    out.append(2 * slashes, L'\\');
    return out + L"\"";
}

bool accounting(HANDLE job, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION& info) {
    return QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &info, sizeof(info), nullptr);
}

bool privateBytes(HANDLE job, const JOBOBJECT_BASIC_ACCOUNTING_INFORMATION& before, unsigned long long& total) {
    // The total process count never decreases. A create/exit race or a denied
    // process query invalidates this memory sample, including PID reuse.
    const size_t bytes = sizeof(JOBOBJECT_BASIC_PROCESS_ID_LIST) + sizeof(ULONG_PTR) * before.ActiveProcesses;
    std::vector<BYTE> storage(bytes);
    auto* list = reinterpret_cast<JOBOBJECT_BASIC_PROCESS_ID_LIST*>(storage.data());
    if (!QueryInformationJobObject(job, JobObjectBasicProcessIdList, list, static_cast<DWORD>(bytes), nullptr)
        || list->NumberOfAssignedProcesses != before.ActiveProcesses
        || list->NumberOfProcessIdsInList != before.ActiveProcesses) return false;
    for (DWORD i = 0; i < list->NumberOfProcessIdsInList; ++i) {
        Handle process{OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, static_cast<DWORD>(list->ProcessIdList[i]))};
        BOOL member = FALSE;
        PROCESS_MEMORY_COUNTERS_EX memory{};
        if (!process.value || !IsProcessInJob(process.value, job, &member) || !member
            || !GetProcessMemoryInfo(process.value, reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&memory), sizeof(memory))) return false;
        total += memory.PrivateUsage;
    }
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION after{};
    return accounting(job, after) && before.TotalProcesses == after.TotalProcesses && before.ActiveProcesses == after.ActiveProcesses;
}
}

int wmain(int argc, wchar_t** argv) {
    if (argc < 4) return 2;
    wchar_t* end = nullptr;
    const long interval = std::wcstol(argv[1], &end, 10);
    if (*end || interval < 25 || interval > 60000) return 2;
    const unsigned long parentPid = std::wcstoul(argv[2], &end, 10);
    if (*end || !parentPid) return 2;
    Handle parent{OpenProcess(SYNCHRONIZE, FALSE, parentPid)};
    if (!parent.value) return failure("Open benchmark driver");
    Handle job{CreateJobObjectW(nullptr, nullptr)};
    if (!job.value) return failure("CreateJobObject");
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(job.value, JobObjectExtendedLimitInformation, &limits, sizeof(limits)))
        return failure("SetInformationJobObject");

    SIZE_T size = 0;
    InitializeProcThreadAttributeList(nullptr, 1, 0, &size);
    std::vector<BYTE> buffer(size);
    STARTUPINFOEXW startup{};
    startup.StartupInfo.cb = sizeof(startup);
    startup.lpAttributeList = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(buffer.data());
    if (!InitializeProcThreadAttributeList(startup.lpAttributeList, 1, 0, &size)) return failure("InitializeProcThreadAttributeList");
    std::wstring command;
    for (int i = 3; i < argc; ++i) {
        if (i > 3) command += L' ';
        command += quote(argv[i]);
    }
    PROCESS_INFORMATION process{};
    const auto start = Clock::now();
    const BOOL created = UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
        &job.value, sizeof(job.value), nullptr, nullptr)
        && CreateProcessW(argv[3], command.data(), nullptr, nullptr, FALSE,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW, nullptr, nullptr, &startup.StartupInfo, &process);
    const DWORD createError = GetLastError();
    DeleteProcThreadAttributeList(startup.lpAttributeList);
    if (!created) {
        SetLastError(createError);
        return failure("Create fixture in job");
    }
    Handle root{process.hProcess};
    CloseHandle(process.hThread);
    HANDLE waitFor[] = {root.value, parent.value};
    Clock::time_point rootExited{};
    for (;;) {
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info{};
        if (!accounting(job.value, info)) return failure("Query job CPU time");
        const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(Clock::now() - start).count();
        unsigned long long memory = 0;
        const bool valid = privateBytes(job.value, info, memory);
        std::printf("{\"elapsedMs\":%lld,\"cpuMs\":%.4f,\"activeProcesses\":%lu,\"totalProcesses\":%lu,\"privateBytes\":",
            static_cast<long long>(elapsed), (info.TotalUserTime.QuadPart + info.TotalKernelTime.QuadPart) / 10000.0,
            info.ActiveProcesses, info.TotalProcesses);
        if (valid) std::printf("%llu", memory);
        else std::fputs("null", stdout);
        std::puts("}");
        std::fflush(stdout);
        if (WaitForSingleObject(root.value, 0) == WAIT_OBJECT_0) {
            DWORD code = 1;
            if (!GetExitCodeProcess(root.value, &code)) return failure("Read fixture exit code");
            if (info.ActiveProcesses == 0) return static_cast<int>(code);
            // Chromium utilities can exit shortly after the main process.
            if (rootExited == Clock::time_point{}) rootExited = Clock::now();
            if (Clock::now() - rootExited >= std::chrono::seconds(3)) {
                std::fputs("Fixture exited with active descendants\n", stderr);
                return 1;
            }
            Sleep(25);
            continue;
        }
        if (WaitForMultipleObjects(2, waitFor, FALSE, static_cast<DWORD>(interval)) == WAIT_OBJECT_0 + 1)
            return 1; // Closing the job terminates its isolated fixture tree.
    }
}
