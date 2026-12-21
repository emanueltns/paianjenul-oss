export const metadata = {
  title: 'Contul meu | paianjenul.ro',
  description: 'Abonamentul Pro, facturarea și firmele pe care le monitorizezi.',
  // A signed-in surface has nothing to offer a crawler and should not compete
  // with the public pages in search results.
  robots: { index: false, follow: false },
}

export default function ContLayout({ children }) {
  return children
}
