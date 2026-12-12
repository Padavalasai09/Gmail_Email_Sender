import Link from "next/link";

export default function WorkspaceNav() {
  return (
    <nav className="workspace-nav" aria-label="Workspace">
      <Link href="/">Outreach</Link>
      <Link href="/jobs">Job leads</Link>
      <Link href="/resumes">Resumes</Link>
      <Link href="/insights">Gmail insights</Link>
    </nav>
  );
}
