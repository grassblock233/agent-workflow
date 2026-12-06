import React, {useEffect, useState} from 'react';
import {createRoot} from 'react-dom/client';
import Workbench from '../features/workbench/Workbench';
import TasksApp from '../features/tasks/TasksApp';

function readMode(): 'tasks' | 'workbench' {
    return location.hash === '#workbench' ? 'workbench' : 'tasks';
}

function Root() {
    const [mode, setMode] = useState<'tasks' | 'workbench'>(readMode);
    useEffect(() => {
        const update = () => setMode(readMode());
        window.addEventListener('hashchange', update);
        return () => window.removeEventListener('hashchange', update);
    }, []);
    return mode === 'workbench' ? <Workbench/> : <TasksApp/>;
}

createRoot(document.getElementById('root')!).render(<React.StrictMode><Root/></React.StrictMode>);
