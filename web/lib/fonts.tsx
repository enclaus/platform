// The direction's fonts (Archivo, Chivo Mono, Instrument Sans, Tiny5), loaded like the prototype.
export function FontLinks() {
  return (
    <>
      <link rel="preconnect" href="https://fonts.googleapis.com" />
      <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
      {/* eslint-disable-next-line @next/next/no-page-custom-font */}
      <link
        rel="stylesheet"
        href="https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@62..125,400..800&family=Chivo+Mono:wght@400;700&family=Instrument+Sans:wght@400;500;600&family=Tiny5&display=swap"
      />
    </>
  );
}
