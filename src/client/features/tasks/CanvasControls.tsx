import {ControlButton, Controls, useReactFlow, useStore} from '@xyflow/react';
import Icon from '../../shared/components/Icon';

export default function CanvasControls({editor = false}: {editor?: boolean}) {
    const {zoomIn, zoomOut, fitView} = useReactFlow();
    const atMax = useStore(state => state.transform[2] >= state.maxZoom);
    const atMin = useStore(state => state.transform[2] <= state.minZoom);
    return <Controls position={editor ? 'bottom-left' : 'bottom-right'} orientation={editor ? 'vertical' : 'horizontal'}
        showZoom={false} showInteractive={false} showFitView={false} aria-label="画布缩放">
        <ControlButton title="放大" aria-label="放大" disabled={atMax} onClick={() => void zoomIn()}><Icon name="plus-lg" size={15}/></ControlButton>
        <ControlButton title="缩小" aria-label="缩小" disabled={atMin} onClick={() => void zoomOut()}><Icon name="dash-lg" size={15}/></ControlButton>
        {editor && <ControlButton title="适应全图" aria-label="适应全图" onClick={() => void fitView()}><Icon name="arrows-fullscreen" size={15}/></ControlButton>}
    </Controls>;
}
