import React from 'react';
import { createRoot } from 'react-dom/client';
import SchemaStudio from './SchemaStudio';
import './studio.css';

const root = document.getElementById('root');
if (!root) throw new Error('Não foi possível localizar a área do Schema Studio.');
createRoot(root).render(<SchemaStudio />);
