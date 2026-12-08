// DEMO_VERSION=2 simulates the app shipping a release with markup changes.
// Read at request time on the server (every page is dynamic), then passed to
// client components as a prop.
export function demoVersion(): 1 | 2 {
  return process.env.DEMO_VERSION === '2' ? 2 : 1;
}
