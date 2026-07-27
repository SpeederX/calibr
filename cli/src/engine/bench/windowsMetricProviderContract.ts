/** Stable metric shapes shared by PowerShell and native Windows providers. */
export interface ProcessHostMetrics {
  process_working_set_mib: number;
  process_private_bytes_mib: number;
  process_virtual_bytes_mib: number;
  process_disk_read_bytes: number;
  process_disk_read_mb_s: number;
  process_page_faults: number;
  process_page_faults_per_sec: number;
}

export type RawProcessHostMetrics = Omit<
  ProcessHostMetrics,
  "process_disk_read_mb_s" | "process_page_faults_per_sec"
>;

export interface WindowsSystemMetrics {
  shared_mib: number;
  disk_read_mb_s: number;
  system_page_reads_per_sec: number;
  system_pages_input_per_sec: number;
  pagefile_usage_pct: number;
}

export interface WindowsMetricProvider {
  sampleProcessHostMetrics(pid: number): Promise<RawProcessHostMetrics>;
  sampleSystemMetrics(): Promise<WindowsSystemMetrics>;
}
