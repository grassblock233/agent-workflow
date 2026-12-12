import 'bootstrap-icons/font/bootstrap-icons.css';
import React from 'react';
import {createRoot} from 'react-dom/client';
import TasksApp from '../features/tasks/TasksApp';

createRoot(document.getElementById('root')!).render(<React.StrictMode><TasksApp/></React.StrictMode>);
