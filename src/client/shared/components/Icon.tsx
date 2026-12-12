type IconName = 'diagram-3-fill' | 'folder-fill' | 'folder-plus' | 'file-earmark-plus' | 'chevron-down' | 'chevron-right'
    | 'person' | 'list' | 'plus-lg' | 'dash-lg' | 'arrow-up' | 'arrow-right' | 'stars' | 'pencil-square' | 'copy'
    | 'arrows-fullscreen' | 'x-lg' | 'trash3' | 'three-dots' | 'check-lg' | 'circle-fill' | 'toggle-on' | 'toggle-off';

export default function Icon({name, size = 20}: {name: IconName; size?: number}) {
    return <i className={`bi bi-${name}`} style={{fontSize: size}} aria-hidden="true"/>;
}
