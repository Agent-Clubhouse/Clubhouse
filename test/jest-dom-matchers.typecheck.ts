import '@testing-library/jest-dom/vitest';
import { expect } from 'vitest';

// Compiled separately because the application tsconfig excludes test sources.
const element = document.createElement('div');
expect(element).toBeInTheDocument();
expect(element).toHaveTextContent('draft');
expect(element).toHaveAttribute('role', 'textbox');
