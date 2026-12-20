declare namespace JSX {
  type Element = unknown;
  interface IntrinsicElements {
    [elemName: string]: any;
  }
}
