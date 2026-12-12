type IconName = 'folder' | 'folderPlus' | 'filePlus' | 'chevron' | 'user' | 'menu' | 'plus' | 'arrow' | 'image' | 'settings' | 'sparkles' | 'edit' | 'copy' | 'panel' | 'expand' | 'close' | 'trash' | 'search';
const paths: Record<IconName, string> = {
    folder: 'M2 6q0-2 2-2h5l3 3h8q2 0 2 2v9q0 2-2 2H4q-2 0-2-2Z',
    folderPlus: 'M2 6q0-2 2-2h5l3 3h8q2 0 2 2v9q0 2-2 2H4q-2 0-2-2ZM9 13h6m-3-3v6',
    filePlus: 'M5 2h9l5 5v15H5ZM14 2v6h5M9 14h6m-3-3v6',
    chevron: 'm6 9 6 6 6-6',
    user: 'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21a8 7 0 0 1 16 0',
    search: 'M20 20l-5-5M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0',
    edit: 'm15 5 4 4M4 20l4-1L20 7l-4-4L4 15z',
    copy: 'M9 9h11v11H9zM15 9V4H4v11h5',
    panel: 'M3 4h18v16H3zM15 4v16',
    expand: 'M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5',
    close: 'm6 6 12 12M6 18 18 6',
    trash: 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7',
    menu: 'M4 6h16M4 12h16M4 18h16',
    plus: 'M12 5v14M5 12h14',
    arrow: 'M12 19V5m-6 6 6-6 6 6',
    image: 'M4 4h16v16H4zM4 16l5-5 4 4 3-3 4 4M8 8h.01',
    settings: 'M9 4h6l1 3 3 1 1 6-3 2-1 4h-6l-1-3-4-2V9l3-1zM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
    sparkles: 'm12 3 2.4 6.6L21 12l-6.6 2.4L12 21l-2.4-6.6L3 12l6.6-2.4z'
};
export default function Icon({name, size = 20}: {name: IconName; size?: number}) {
    return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]}/></svg>
}
