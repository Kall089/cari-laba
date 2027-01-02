/** Kunci pilihan tampilan di browser. Dipakai skrip awal dan tombolnya, jadi hanya ditulis di sini. */
export const THEME_KEY = "carilaba:theme";

/**
 * Jalan sebelum halaman digambar supaya mode gelap tidak berkedip putih dulu. Selama pemilik belum
 * memilih, tampilannya mengikuti pengaturan perangkat.
 */
export const THEME_SCRIPT = `(function(){var c=null;try{c=localStorage.getItem("${THEME_KEY}")}catch(e){}var d=c?c==="dark":matchMedia("(prefers-color-scheme: dark)").matches;document.documentElement.classList.toggle("dark",d)})()`;
