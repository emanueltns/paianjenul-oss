import * as React from 'react'

// Where Dialog and Popover portals mount. Undefined means document.body. A page
// whose theme tokens live on its own root (the /investigate .lp root) provides
// an element inside that root, so its dialogs read the same tokens.
export const PortalContainer = React.createContext(undefined)
